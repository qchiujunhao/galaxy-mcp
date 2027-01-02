"""Tool searches share the list a Galaxy shows to anyone, and nobody's own list."""

from concurrent.futures import ThreadPoolExecutor
from urllib.parse import parse_qs, urlsplit

import pytest
import responses

from galaxy_mcp import server, tool_list
from galaxy_mcp.client import GalaxyInstance

from .test_helpers import galaxy_state, search_tools_by_keywords_fn, search_tools_fn

GALAXY = "https://galaxy.example"
SHED = "toolshed.g2.bx.psu.edu/repos/iuc/cat/cat"


def row(tool_id, **extra):
    return {"id": tool_id, "name": tool_id, "description": "", **extra}


class Galaxy:
    """A public list, more for the key "member", a data manager for "admin", one hidden tool."""

    def __init__(self, mock):
        self.public = [row("cat1")]
        self.own = {"member": [row("cat1"), row("licensed")], "admin": [row("cat1"), row("mgr")]}
        self.found = ["cat1"]
        self.open = True
        self.asked = []
        mock.add_callback(
            responses.GET, responses.matchers.re.compile(f"{GALAXY}/.*"), callback=self._answer
        )

    def _answer(self, request):
        key = request.headers.get("x-api-key", "nobody")
        url = urlsplit(request.url)
        name = url.path.removeprefix("/api/tools").strip("/")
        if "q" in parse_qs(url.query):
            return self._json(self.found)
        self.asked.append(f"{key} {name or 'list'}")
        if name == "old":
            return self._json(row("old", hidden=True))
        mine = self.own.get(key, self.public)
        if name:
            held = [tool for tool in mine if tool["id"] == name]
            return self._json({**held[0], "hidden": ""} if held else {}, 200 if held else 404)
        if key == "nobody" and not self.open:
            return self._json({"err_msg": "sign in"}, 403)
        return self._json(mine)

    @staticmethod
    def _json(body, status=200):
        return status, {}, server.json.dumps(body)


@pytest.fixture
def galaxy(monkeypatch):
    tool_list.clear_tool_lists()
    monkeypatch.setitem(galaxy_state, "connected", True)
    with responses.RequestsMock(assert_all_requests_are_fired=False) as mock:
        yield Galaxy(mock)
    tool_list.clear_tool_lists()


def search(monkeypatch, key, query="some tool"):
    monkeypatch.setitem(galaxy_state, "gi", GalaxyInstance(url=GALAXY, key=key))
    return [tool["id"] for tool in search_tools_fn(query).data]


def test_searches_share_one_list_asked_for_without_a_key(galaxy, monkeypatch):
    assert search(monkeypatch, "a") == ["cat1"]
    assert search(monkeypatch, "b") == ["cat1"]
    assert search_tools_by_keywords_fn(["some tool", "other tool"]).data[0]["id"] == "cat1"
    assert galaxy.asked == ["nobody list"]


def test_callers_at_the_same_moment_wait_for_one_fetch(galaxy):
    def ask(key):
        gi = GalaxyInstance(url=GALAXY, key=key)
        return tool_list.with_tool_list(gi, ["cat1"], [], len)

    with ThreadPoolExecutor(8) as pool:
        assert list(pool.map(ask, "abcdefgh")) == [1] * 8
    assert galaxy.asked == ["nobody list"]


def test_a_restricted_tool_goes_only_to_those_who_have_it(galaxy, monkeypatch):
    galaxy.found = ["cat1", "licensed"]
    assert search(monkeypatch, "member") == ["cat1", "licensed"]
    assert search(monkeypatch, "other") == ["cat1"]


def test_a_tool_the_server_hides_is_asked_about_once(galaxy, monkeypatch):
    galaxy.found = ["cat1", "old"]
    for _ in range(3):
        assert search(monkeypatch, "a") == ["cat1"]
    assert galaxy.asked == ["nobody list", "a old"]


def test_an_id_only_the_callers_own_list_holds_is_found(galaxy, monkeypatch):
    assert search(monkeypatch, "a", "mgr") == ["cat1"]
    assert search(monkeypatch, "admin", "mgr") == ["mgr", "cat1"]
    galaxy.asked.clear()
    # Text that is no ID is not asked for: it could climb out of the path, or reload a tool.
    for query in ["..", "../histories", "cat1/reload", f"{SHED}/reload", f"{SHED}/1.0/reload"]:
        search(monkeypatch, "a", query)
    assert galaxy.asked == []


def test_the_list_is_renewed_after_an_hour(galaxy, monkeypatch):
    search(monkeypatch, "a")
    now = tool_list.time.monotonic()
    monkeypatch.setattr(tool_list.time, "monotonic", lambda: now + tool_list.MAX_AGE_SECONDS)
    search(monkeypatch, "a")
    assert galaxy.asked == ["nobody list", "nobody list"]


def test_the_callers_own_list_is_used_where_strangers_get_none(galaxy, monkeypatch):
    galaxy.open = False
    galaxy.found = ["licensed"]
    assert search(monkeypatch, "member") == ["licensed"]


def test_the_callers_own_list_is_used_when_the_search_found_nothing(galaxy, monkeypatch):
    galaxy.found = []
    assert search(monkeypatch, "member", "licen") == ["licensed"]
    assert galaxy.asked == ["member list"]


def test_a_server_that_stops_answering_is_not_asked_by_every_caller(galaxy, monkeypatch):
    # The first fetch fails; the rest within a few seconds share that failure and fall through to
    # their own list rather than each waiting on the server again.
    search(monkeypatch, "member")  # prime nothing: public list works once, then make it fail
    galaxy.open = False
    tool_list.clear_tool_lists()
    galaxy.found = ["licensed"]
    galaxy.asked.clear()

    def ask(_):
        return search(monkeypatch, "member")

    with ThreadPoolExecutor(8) as pool:
        list(pool.map(ask, range(8)))
    # One failed public list is shared; the rest do not re-ask it.
    assert galaxy.asked.count("nobody list") == 1


def test_a_non_list_answer_falls_through_to_the_own_list(galaxy, monkeypatch):
    galaxy.public = {"err_msg": "maintenance"}  # not an array
    galaxy.found = ["licensed"]
    assert search(monkeypatch, "member") == ["licensed"]


def test_only_so_many_servers_are_kept(galaxy, monkeypatch):
    # Priming more servers than the cap drops the oldest; the cache never grows without bound.
    for n in range(tool_list.MAX_SERVERS + 3):
        tool_list._slot_for(f"server-{n}")
    assert len(tool_list._slots) <= tool_list.MAX_SERVERS
