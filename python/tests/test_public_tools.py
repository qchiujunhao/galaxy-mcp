"""The public tool list that all callers of the tool searches share."""

import threading
import time
from unittest.mock import patch

import pytest
import responses
from bioblend.galaxy import GalaxyInstance

from galaxy_mcp import server
from galaxy_mcp.server import _public_tools, _PublicToolsEntry, _tools_to_search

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
        time.sleep(0.05)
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
    return [tool["id"] for tool in _tools_to_search(gi, found, list(queries)).tools]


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
    _public_tools[API].until = 0.0
    lists[None] = ["cat1", "new"]
    with _public_tools[API].lock:  # Another caller is at it.
        assert search("a", ["cat1"]) == ["cat1", SHED_FASTQC]
    assert search("a", ["cat1"]) == ["cat1", "new"]
    assert asked == [None, None]


def test_a_server_that_lists_nothing_to_strangers_is_asked_once_a_minute(galaxy):
    lists, asked = galaxy
    lists[None] = None
    for _ in range(3):
        assert search("member", ["cat1"]) == lists["member"]
    assert asked == [None, "member", "member", "member"]
    with patch("galaxy_mcp.server.time.monotonic", return_value=time.monotonic() + 61):
        search("member", ["cat1"])
    assert asked[4:] == [None, "member"]


def test_six_lists_at_most_until_one_expires(galaxy):
    _, asked = galaxy
    _public_tools.clear()
    listed = server._PublicTools(server._index_tools([]), set())
    others = [_PublicToolsEntry(listed, until=float("inf")) for _ in range(6)]
    _public_tools.update({f"https://g{n}.example/api": entry for n, entry in enumerate(others)})
    others[2].until = others[3].until = 0.0
    with others[2].lock, others[3].lock:  # Being renewed.
        search("member", ["cat1"])
    assert asked == ["member"]
    search("member", ["cat1"])
    assert asked == ["member", None]
    assert list(_public_tools.values())[:4] == [others[0], others[1], others[4], others[5]]


def test_a_server_without_a_public_list_takes_no_place(galaxy):
    _, asked = galaxy
    _public_tools.clear()
    for n in range(6):
        _public_tools[f"https://g{n}.example/api"] = _PublicToolsEntry(until=float("inf"))
    search("member", ["cat1"])
    assert asked == [None]


def test_callers_that_arrive_together_share_one_fetch(galaxy):
    _, asked = galaxy
    threads = [threading.Thread(target=search, args=("a", ["cat1"])) for _ in range(5)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert asked == [None]


def test_the_old_list_stays_when_its_renewal_fails(galaxy):
    lists, asked = galaxy
    search("a", ["cat1"])
    _public_tools[API].until = 0.0
    lists[None] = None
    for _ in range(2):
        assert search("a", ["cat1"]) == ["cat1", SHED_FASTQC]
    assert asked == [None, None]


def test_a_failure_stands_for_a_minute_from_its_end(galaxy):
    lists, _ = galaxy
    lists[None] = None
    start = time.monotonic()
    search("member", ["cat1"])
    assert _public_tools[API].until >= start + 0.05 + server._TOOL_LIST_TIMEOUT


def test_a_server_that_hangs_does_not_hold_up_another(galaxy):
    hung = _public_tools["https://hung.example/api"] = _PublicToolsEntry()
    with hung.lock:
        assert search("a", ["cat1"]) == ["cat1", SHED_FASTQC]


def test_no_login_and_no_redirect_for_the_public_list(galaxy, tmp_path, monkeypatch):
    (tmp_path / "netrc").write_text("machine galaxy.example login me password secret")
    monkeypatch.setenv("NETRC", str(tmp_path / "netrc"))
    with patch("galaxy_mcp.server.requests.get", wraps=server.requests.get) as get:
        search("a", ["cat1"])
    assert get.call_args.kwargs["allow_redirects"] is False
    sent = [call.request for call in responses.calls]
    assert all("Authorization" not in request.headers for request in sent)


@pytest.mark.parametrize(
    ("found", "used"),
    [
        ({"cat": ["cat1"], "qc": [SHED_FASTQC]}, [None]),
        ({"cat": ["cat1"], "qc": ["fastqc"]}, [None, "fastqc", "member"]),
        ({"cat": ["cat1"], "qc": None}, ["member"]),
    ],
)
def test_keywords_need_every_hit_on_the_public_list(galaxy, found, used):
    _, asked = galaxy
    gi = GalaxyInstance("https://galaxy.example", "member")
    with (
        patch("galaxy_mcp.server._get_request_connection_state", lambda: None, create=True),
        patch("galaxy_mcp.server.ensure_connected", lambda: {"gi": gi}),
        patch("galaxy_mcp.server._galaxy_tool_search", lambda _, query: found[query]),
    ):
        server.search_tools_by_keywords(list(found))
    assert asked == used
