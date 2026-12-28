"""run_tool on a Galaxy that takes tool requests (POST /api/jobs)."""

import json
from pathlib import Path

import pytest
import responses
from bioblend.galaxy import GalaxyInstance

from galaxy_mcp import tool_request
from galaxy_mcp.server import galaxy_state
from galaxy_mcp.tool_request import nested_inputs
from tests.test_helpers import get_tool_details_fn, run_tool_fn

URL = "http://tool-request-test.invalid"
API = f"{URL}/api"
READS = {"src": "hda", "id": "f2db41e1fa331b3e"}
PAIRS = {"src": "hdca", "id": "c0ffeec0ffeec0ff"}
CONTRACT = json.loads(
    (Path(__file__).parents[2] / "contract" / "tool-request-inputs.json").read_text()
)
TREE = CONTRACT["tool"]


@pytest.mark.parametrize("case", CONTRACT["cases"], ids=lambda case: json.dumps(case["flat"]))
def test_nested_inputs(case):
    assert nested_inputs(TREE, case["flat"]) == case["nested"]


@pytest.fixture
def galaxy(monkeypatch):
    monkeypatch.setattr("galaxy_mcp.server._get_tool_credentials_context", lambda *a, **k: None)
    monkeypatch.setattr(tool_request, "REQUEST_POLL_SECONDS", 0)
    gi = GalaxyInstance(url=URL, key="notakey")
    galaxy_state.update({"connected": True, "gi": gi, "url": f"{URL}/", "api_key": "notakey"})
    with responses.RequestsMock(assert_all_requests_are_fired=False) as mock:
        mock.get(f"{API}/version", json={"version_major": "26.2"})
        mock.get(f"{API}/tools/trim", json=TREE)
        mock.post(f"{API}/jobs", json={"tool_request_id": "r1"})
        mock.get(f"{API}/jobs", json=[ROWS["j2"] | {"handler": "main"}, ROWS["j1"]])
        mock.get(f"{API}/jobs/j1", json=JOB)
        mock.get(f"{API}/datasets/d1", json={"id": "d1", "name": "Trimmed", "state": "new"})
        yield mock


ROWS = {name: {"id": name, "state": "new", "tool_id": "trim"} for name in ("j1", "j2")}
JOB = {
    "id": "j1",
    "state": "new",
    "outputs": {"out": {"src": "hda", "id": "d1"}},
    "output_collections": {"list": {"src": "hdca", "id": "c1"}},
}


REQUEST = {"id": "r1", "state_message": None, "jobs": [], "implicit_collections": []}


def _config(mock, **settings):
    mock.get(f"{API}/configuration", json=settings)


def _request(mock, state, **detail):
    mock.get(f"{API}/tool_requests/r1/state", json="new")
    mock.get(f"{API}/tool_requests/r1/state", json=state)
    mock.get(f"{API}/tool_requests/r1", json=REQUEST | {"state": state, **detail})


def test_the_run_is_submitted_nested_and_answers_as_before(galaxy):
    _config(galaxy, enable_tool_requests=True, enable_celery_tasks=True)
    _request(galaxy, "submitted", jobs=[{"src": "job", "id": "j1"}])
    galaxy.get(f"{API}/dataset_collections/c1", json={"id": "c1", "elements": []})

    result = run_tool_fn("h1", "trim", {"reads": READS, "adv|seed": "3"})

    sent = json.loads(next(c.request.body for c in galaxy.calls if c.request.method == "POST"))
    assert sent["inputs"] == {"reads": READS, "adv": {"seed": 3}}
    assert sent["tool_version"] == "2.0"
    assert sent["strict"] is True
    assert result.message == "Started tool 'trim' in history 'h1'"
    assert result.data["jobs"] == [{**ROWS["j1"], "tool_version": "2.0"}]
    assert [(o["id"], o["output_name"]) for o in result.data["outputs"]] == [("d1", "out")]
    assert [c["output_name"] for c in result.data["output_collections"]] == ["list"]
    assert result.data["implicit_collections"] == []


def test_a_mapped_run_reads_its_outputs_off_the_collection(galaxy):
    _config(galaxy, enable_tool_requests=True, enable_celery_tasks=True)
    mapped = {"src": "hdca", "id": "c1", "output_name": "out"}
    refs = [{"src": "job", "id": "j1"}, {"src": "job", "id": "j2"}]
    _request(galaxy, "submitted", jobs=refs, implicit_collections=[mapped])
    pair = {"id": "c2", "elements": [{"object": {"id": "d1"}}, {"object": {"id": "d2"}}]}
    galaxy.get(f"{API}/dataset_collections/c1", json={"id": "c1", "elements": [{"object": pair}]})

    result = run_tool_fn("h1", "trim", {"reads": {"batch": True, "values": [PAIRS]}})

    assert result.data["jobs"] == [ROWS[name] | {"tool_version": "2.0"} for name in ("j1", "j2")]
    assert result.data["outputs"] == [
        {"id": "d1", "output_name": "out"},
        {"id": "d2", "output_name": "out"},
    ]
    assert [c["output_name"] for c in result.data["implicit_collections"]] == ["out"]


def test_a_request_that_fails_in_the_worker_is_an_input_error(galaxy):
    _config(galaxy, enable_tool_requests=True, enable_celery_tasks=True)
    _request(galaxy, "failed", state_message={"err_msg": "Parameter 'lines': too many"})

    with pytest.raises(ValueError, match="Parameter 'lines': too many"):
        run_tool_fn("h1", "trim", {"lines": 5})


def test_a_request_still_waiting_answers_with_its_id(galaxy, monkeypatch):
    _config(galaxy, enable_tool_requests=True, enable_celery_tasks=True)
    monkeypatch.setattr(tool_request, "REQUEST_TIMEOUT_SECONDS", -1)
    _request(galaxy, "new")

    result = run_tool_fn("h1", "trim", {"lines": 5})

    assert result.data["tool_request_id"] == "r1"
    assert result.data["jobs"] == []
    assert "Do not submit it again" in result.message


def test_a_read_that_fails_after_submitting_is_not_a_failed_run(galaxy):
    _config(galaxy, enable_tool_requests=True, enable_celery_tasks=True)
    galaxy.get(f"{API}/tool_requests/r1/state", status=502)

    result = run_tool_fn("h1", "trim", {"lines": 5})

    assert result.data["tool_request_id"] == "r1"
    assert "Do not submit it again" in result.message


@pytest.mark.parametrize(
    "settings",
    [
        {},
        {"enable_celery_tasks": True},
        {"enable_tool_requests": False, "enable_celery_tasks": True},
        {"enable_tool_requests": True, "enable_celery_tasks": False},
    ],
)
def test_a_galaxy_that_does_not_ask_for_it_keeps_the_old_endpoint(galaxy, settings):
    _config(galaxy, **settings)
    galaxy.post(f"{API}/tools", json={"jobs": [{"id": "j1"}], "outputs": []})

    run_tool_fn("h1", "trim", {"lines": "5"})

    posted = [c.request.url for c in galaxy.calls if c.request.method == "POST"]
    assert posted == [f"{API}/tools"]


def test_a_run_uses_the_version_galaxy_has_now(galaxy):
    """The schema read before an upgrade does not pin the run to the version it was read for."""
    _config(galaxy, enable_tool_requests=True, enable_celery_tasks=True)
    _request(galaxy, "submitted", jobs=[{"src": "job", "id": "j1"}])
    get_tool_details_fn("trim", io_details=True)
    run_tool_fn("h1", "trim", {"reads": READS})
    galaxy.replace("GET", f"{API}/tools/trim", json=TREE | {"version": "3.0"})

    run_tool_fn("h1", "trim", {"reads": READS})

    posts = [json.loads(c.request.body) for c in galaxy.calls if c.request.method == "POST"]
    assert [sent["tool_version"] for sent in posts] == ["2.0", "3.0"]


def test_stored_credentials_go_with_the_request(galaxy, monkeypatch):
    context = [{"user_credentials_id": "c1"}]
    monkeypatch.setattr("galaxy_mcp.server._get_tool_credentials_context", lambda *a, **k: context)
    _config(galaxy, enable_tool_requests=True, enable_celery_tasks=True)
    _request(galaxy, "submitted", jobs=[{"src": "job", "id": "j1"}])

    run_tool_fn("h1", "trim", {"reads": READS})

    sent = json.loads(next(c.request.body for c in galaxy.calls if c.request.method == "POST"))
    assert sent["credentials_context"] == context


def test_a_request_that_made_no_job_is_a_failed_run(galaxy):
    _config(galaxy, enable_tool_requests=True, enable_celery_tasks=True)
    _request(galaxy, "submitted")

    with pytest.raises(ValueError, match="Galaxy made no job for it"):
        run_tool_fn("h1", "trim", {"lines": 5})


def test_a_job_that_cannot_be_read_is_still_reported(galaxy):
    _config(galaxy, enable_tool_requests=True, enable_celery_tasks=True)
    _request(galaxy, "submitted", jobs=[{"src": "job", "id": "j1"}, {"src": "job", "id": "j2"}])
    galaxy.get(f"{API}/jobs/j2", status=502)
    galaxy.get(f"{API}/dataset_collections/c1", json={"id": "c1", "elements": []})

    result = run_tool_fn("h1", "trim", {"reads": READS})

    assert [job["id"] for job in result.data["jobs"]] == ["j1", "j2"]
    assert result.data["incomplete"] is True
    assert "Do not submit it again" in result.message


def test_inputs_only_the_old_endpoint_can_run_go_there(galaxy):
    _config(galaxy, enable_tool_requests=True, enable_celery_tasks=True)
    galaxy.post(f"{API}/tools", json={"jobs": [], "outputs": []})

    run_tool_fn("h1", "trim", {"lines": 5, "use_cached_job": True})

    assert [c.request.url for c in galaxy.calls if c.request.method == "POST"] == [f"{API}/tools"]
