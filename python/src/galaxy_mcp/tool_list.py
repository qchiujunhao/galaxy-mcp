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


@dataclass
class _PublicList:
    """What a server lists to anyone, signed in or not."""

    lock: threading.Lock = field(default_factory=threading.Lock)
    tools: Tools = field(default_factory=list)
    ids: set[str] = field(default_factory=set)
    # Every ID, lowercase, in the forms a search matches it: whole, without its version, short.
    names: set[str] = field(default_factory=set)
    # Tools the search index names and no list holds, because the server hides them.
    hidden: set[str] = field(default_factory=set)
    fetched_at: float | None = None


_public_lists: dict[str, _PublicList] = {}
_public_lists_lock = threading.Lock()
# A caller's own list is as large as the public one, 20 MB of JSON on usegalaxy.eu and several
# times that once parsed, so few are in memory at once. Counted per server: one that answers
# slowly holds up only its own callers.
_own_lists: dict[str, threading.Semaphore] = {}


def clear_tool_lists() -> None:
    """Forget the lists. For tests."""
    with _public_lists_lock:
        _public_lists.clear()


def _public_list(gi: GalaxyInstance) -> _PublicList:
    """The server's public list, asked for without the caller's key."""
    with _public_lists_lock:
        known = _public_lists.setdefault(gi.base_url, _PublicList())
    with known.lock:
        if known.fetched_at is None or time.monotonic() - known.fetched_at >= MAX_AGE_SECONDS:
            response = requests.get(
                f"{gi.url}/tools",
                params={"in_panel": "False"},
                timeout=FETCH_TIMEOUT,
                verify=gi.verify,
                allow_redirects=False,
            )
            response.raise_for_status()
            known.tools = response.json()
            known.ids = {tool["id"] for tool in known.tools}
            known.names = {
                name.lower()
                for tool_id in known.ids
                for name in (tool_id, tool_family(tool_id), short_tool_id(tool_id))
            }
            known.hidden = set()
            known.fetched_at = time.monotonic()
    return known


def _holds_all(known: _PublicList, found: list[str], gi: GalaxyInstance) -> bool:
    """Whether the public list holds every tool found, apart from those the server hides."""
    for tool_id in found:
        if tool_id in known.ids or tool_id in known.hidden:
            continue
        response = gi.make_get_request(f"{gi.url}/tools/{quote(tool_id)}")
        response.raise_for_status()
        if not response.json().get("hidden"):
            return False
        known.hidden.add(tool_id)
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
        try:
            known = _public_list(gi)
            if _holds_all(known, found, gi) and not any(
                _names_another(known, query, gi) for query in queries
            ):
                return use(known.tools)
        except requests.RequestException:
            # A server that lists nothing to strangers; the caller's own list says what is
            # wrong, if anything.
            pass
    with _public_lists_lock:
        turn = _own_lists.setdefault(gi.base_url, threading.Semaphore(2))
    with turn:
        return use(gi.tools.get_tools())
