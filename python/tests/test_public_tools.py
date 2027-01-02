"""The public tool list that all callers of the tool searches share."""

import threading
from unittest.mock import patch

import pytest
import responses
from bioblend.galaxy import GalaxyInstance

from galaxy_mcp import server
from galaxy_mcp.server import _public_tools, _tools_to_search

API = "https://galaxy.example/api"
SHED_FASTQC = "toolshed.g2.bx.psu.edu/repos/devteam/fastqc/fastqc/0.74+galaxy0"


@pytest.fixture
def galaxy():
    """A Galaxy with a public list, more for the key "member", and one hidden tool."""
    lists = {None: ["cat1", SHED_FASTQC], "member": ["cat1", SHED_FASTQC, "fastqc", "manage_data"]}
    asked = []

    def listing(request):
        key = request.headers.get("x-api-key")
        asked.append(key)
        ids = lists.get(key, lists[None])
        if ids is None:
            return (403, {}, "{}")
        return (200, {}, server.json.dumps([{"id": i, "name": i} for i in ids]))

    def details(request):
        asked.append(request.url.rsplit("/", 1)[1].split("?")[0])
        hidden = request.url.split("?")[0].endswith("/old")
        return (200, {}, server.json.dumps({"id": "x", "hidden": hidden}))

    _public_tools.clear()
    with responses.RequestsMock(assert_all_requests_are_fired=False) as mock:
        mock.add_callback(responses.GET, f"{API}/tools", listing)
        for tool_id in ("old", "fastqc", "new"):
            mock.add_callback(responses.GET, f"{API}/tools/{tool_id}", details)
        yield lists, asked
    _public_tools.clear()


def search(key, found, *queries):
    gi = GalaxyInstance("https://galaxy.example", key)
    return [tool["id"] for tool in _tools_to_search(gi, found, list(queries))]


def test_one_list_without_a_key_for_every_caller(galaxy):
    lists, asked = galaxy
    assert search("a", ["cat1"]) == search("b", ["cat1"]) == lists[None]
    assert asked == [None]


def test_a_restricted_tool_only_for_those_whose_own_list_holds_it(galaxy):
    lists, _ = galaxy
    # Its short name is that of a public tool, which must not pass for it.
    assert search("member", ["fastqc"]) == lists["member"]
    assert search("other", ["fastqc"]) == lists[None]


def test_a_hidden_tool_is_looked_up_once(galaxy):
    _, asked = galaxy
    for _ in range(3):
        search("a", ["cat1", "old"])
    assert asked == [None, "old"]


def test_an_id_only_the_callers_own_list_may_hold(galaxy):
    _, asked = galaxy
    assert "manage_data" in search("member", ["cat1"], "manage_data")
    search("member", ["cat1"], "fastqc", "rna-seq")
    assert asked == [None, "member"]


def test_the_own_list_when_the_search_found_nothing(galaxy):
    _, asked = galaxy
    search("member", None, "x")
    assert asked == ["member"]


def test_the_old_list_serves_while_one_caller_renews_it(galaxy):
    lists, asked = galaxy
    search("a", ["cat1"])
    kept, _ = _public_tools[API]
    _public_tools[API] = (kept, 0.0)
    lists[None] = ["cat1", "new"]
    with server._public_tools_lock:  # Another caller is at it.
        assert search("a", ["cat1"]) == ["cat1", SHED_FASTQC]
    assert search("a", ["cat1"]) == ["cat1", "new"]
    assert asked == [None, None]


def test_a_server_that_lists_nothing_to_strangers_is_asked_once_a_minute(galaxy):
    lists, asked = galaxy
    lists[None] = None
    for _ in range(3):
        assert search("member", ["cat1"]) == lists["member"]
    assert asked == [None, "member", "member", "member"]
    with patch("galaxy_mcp.server.time.monotonic", return_value=server.time.monotonic() + 61):
        search("member", ["cat1"])
    assert asked[4:] == [None, "member"]


def test_a_list_nobody_used_for_an_hour_goes(galaxy):
    _public_tools["https://other.example/api"] = (None, server.time.monotonic() - 60 * 60 - 1)
    search("a", ["cat1"])
    assert list(_public_tools) == [API]


def test_callers_that_arrive_together_share_one_fetch(galaxy):
    _, asked = galaxy
    threads = [threading.Thread(target=search, args=("a", ["cat1"])) for _ in range(5)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert asked == [None]
