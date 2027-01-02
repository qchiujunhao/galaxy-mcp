"""The tool list a Galaxy shows to anyone, fetched once and shared by every search.

The TypeScript server's galaxy-ops/src/tool-list.ts is the same code in the other language.
"""

import re
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any, TypeVar
from urllib.parse import quote

import requests

from galaxy_mcp.client import GalaxyInstance

T = TypeVar("T")
Tools = list[dict[str, Any]]

MAX_AGE_SECONDS = 60 * 60
# Others wait for a list being fetched, so a server that stops answering must not hold them.
FETCH_TIMEOUT = 2 * 60


def tool_family(tool_id: str) -> str:
    """A tool ID without its version: a Tool Shed GUID loses its last segment.

    Galaxy's listing has a row per installed version, and its search answers with versioned
    GUIDs; both are grouped by this.
    """
    return tool_id.rsplit("/", 1)[0] if "/repos/" in tool_id else tool_id


def short_tool_id(tool_id: str) -> str:
    """The tool's own ID: the segment of a Tool Shed GUID before the version."""
    parts = tool_id.split("/")
    return parts[-2] if "/repos/" in tool_id and len(parts) > 2 else tool_id


# A server that cannot be listed should not be asked again by every waiting search; the first
# failure stands for this long, so the rest fall through to their own list at once.
FAIL_MEMO_SECONDS = 10
# Each list is 20 MB of JSON on usegalaxy.eu and several times that parsed. Only so many servers
# are kept; the rest are fetched again when next needed.
MAX_SERVERS = 8


@dataclass
class _PublicList:
    """One server's list, as it was at one moment. Built whole, then shared; never edited in place.

    ``hidden`` is the exception: tools the search index names and no list holds, learned one at a
    time and guarded by ``hidden_lock``.
    """

    tools: Tools
    ids: set[str]
    # Every ID, lowercase, in the forms a search matches it: whole, without its version, short.
    names: set[str]
    fetched_at: float
    hidden: set[str] = field(default_factory=set)
    hidden_lock: threading.Lock = field(default_factory=threading.Lock)

    def note_hidden(self, tool_id: str) -> None:
        with self.hidden_lock:
            self.hidden.add(tool_id)

    def hides(self, tool_id: str) -> bool:
        with self.hidden_lock:
            return tool_id in self.hidden


@dataclass
class _Slot:
    """A server's place in the cache: one fetch at a time, the last result or the last failure."""

    lock: threading.Lock = field(default_factory=threading.Lock)
    known: _PublicList | None = None
    failed_at: float | None = None
    error: Exception | None = None


_slots: dict[str, _Slot] = {}
_slots_lock = threading.Lock()
# A caller's own list is as large as the public one, so few are in memory at once. Counted per
# server: one that answers slowly holds up only its own callers.
_own_lists: dict[str, threading.Semaphore] = {}


def clear_tool_lists() -> None:
    """Forget the lists. For tests."""
    with _slots_lock:
        _slots.clear()


def _build(payload: Any, now: float) -> _PublicList:
    """Turn Galaxy's answer into a list, keeping only rows that carry a string ID.

    Galaxy answers with a flat array of tools. Anything else (an error page parsed as JSON, a
    panel object) is not a list we can search, so it is refused rather than half-read.
    """
    if not isinstance(payload, list):
        raise ValueError("Galaxy's tool list was not a list")
    tools = [tool for tool in payload if isinstance(tool, dict) and isinstance(tool.get("id"), str)]
    ids = {tool["id"] for tool in tools}
    names = {
        name.lower()
        for tool_id in ids
        for name in (tool_id, tool_family(tool_id), short_tool_id(tool_id))
    }
    return _PublicList(tools=tools, ids=ids, names=names, fetched_at=now)


def _slot_for(base_url: str) -> _Slot:
    """This server's slot, making room first so only a few servers' lists stay in memory."""
    with _slots_lock:
        slot = _slots.get(base_url)
        if slot is None:
            if len(_slots) >= MAX_SERVERS:
                # Drop the server listed longest ago. A slot still being fetched (no list yet)
                # is never the victim, so a fetch in progress is left alone.
                def age(url: str) -> float:
                    known = _slots[url].known
                    return known.fetched_at if known is not None else float("inf")

                del _slots[min(_slots, key=age)]
            slot = _slots[base_url] = _Slot()
        return slot


def _public_list(gi: GalaxyInstance) -> _PublicList:
    """The server's public list, asked for without the caller's key.

    One caller fetches; the rest wait on the lock and find it ready. A fresh failure is shared for
    a few seconds, so a server that has just stopped answering is not asked again by every search.
    """
    slot = _slot_for(gi.base_url)
    with slot.lock:
        now = time.monotonic()
        if slot.known is not None and now - slot.known.fetched_at < MAX_AGE_SECONDS:
            return slot.known
        if slot.failed_at is not None and now - slot.failed_at < FAIL_MEMO_SECONDS:
            raise slot.error  # type: ignore[misc]
        try:
            response = requests.get(
                f"{gi.url}/tools",
                params={"in_panel": "False"},
                timeout=FETCH_TIMEOUT,
                verify=gi.verify,
                allow_redirects=False,
            )
            response.raise_for_status()
            known = _build(response.json(), time.monotonic())
        except Exception as error:
            slot.failed_at = time.monotonic()
            slot.error = error
            raise
        slot.known = known
        slot.failed_at = slot.error = None
        return known


def _holds_all(known: _PublicList, found: list[str], gi: GalaxyInstance) -> bool:
    """Whether the public list holds every tool found, apart from those the server hides."""
    for tool_id in found:
        if tool_id in known.ids or known.hides(tool_id):
            continue
        response = gi.make_get_request(f"{gi.url}/tools/{quote(tool_id)}")
        response.raise_for_status()
        if not response.json().get("hidden"):
            return False
        known.note_hidden(tool_id)
    return True


# A tool ID, plain or from a Tool Shed with or without its version. Nothing else may go into the
# path: GET /api/tools/{id}/reload, for one, reloads the tool.
_TOOL_ID = re.compile(r"\w[\w+.-]*(/repos(/\w[\w+.-]*){3}(/\d[\w+.-]*)?)?", re.ASCII)


def _names_another(known: _PublicList, query: str, gi: GalaxyInstance) -> bool:
    """Whether a query is the ID of a tool that only the caller's own list holds.

    Galaxy's search does not find every tool by its ID: it leaves out data managers, which only
    administrators see.
    """
    tool_id = query.strip()
    if not _TOOL_ID.fullmatch(tool_id) or tool_id.lower() in known.names:
        return False
    try:
        return not _holds_all(known, [tool_id], gi)
    except requests.RequestException:
        return False  # No such tool, or not for this caller.


def with_tool_list(
    gi: GalaxyInstance, found: list[str] | None, queries: list[str], use: Callable[[Tools], T]
) -> T:
    """Give ``use`` the tools to look through for ``queries``, given what Galaxy's search found.

    That is the public list when it holds all of them. Otherwise, or when the search found
    nothing usable (None), it is the caller's own list: the server restricts a tool to some
    users, or has installed one since.
    """
    if found is not None:
        public: _PublicList | None = None
        try:
            known = _public_list(gi)
            if _holds_all(known, found, gi) and not any(
                _names_another(known, query, gi) for query in queries
            ):
                public = known
        except (requests.RequestException, ValueError):
            # A server that lists nothing to strangers, or answers with something that is not a
            # list; the caller's own list says what is wrong, if anything.
            public = None
        if public is not None:
            return use(public.tools)
    with _slots_lock:
        turn = _own_lists.setdefault(gi.base_url, threading.Semaphore(2))
    with turn:
        return use(gi.tools.get_tools())
