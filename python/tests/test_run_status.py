"""get_run_status: one read of a run you started, added up to one state."""

import pytest
import responses
from bioblend.galaxy import GalaxyInstance

from galaxy_mcp.server import galaxy_state
from tests.test_helpers import get_run_status_fn

BASE = "http://localhost:8080"
INVOCATION = "0123456789abcdef"
A = "aaaaaaaaaaaaaaaa"
B = "bbbbbbbbbbbbbbbb"


@pytest.fixture(autouse=True)
def connected():
    galaxy_state["connected"] = True
    galaxy_state["gi"] = GalaxyInstance(url=BASE, key="test_key")
    galaxy_state["url"] = f"{BASE}/"
    galaxy_state["api_key"] = "test_key"
    yield
    galaxy_state["connected"] = False
    galaxy_state["gi"] = None


def add(path, body=None, status=200):
    responses.add(responses.GET, f"{BASE}/api/{path}", json=body, status=status)


def job(job_id, state, **extra):
    add(f"jobs/{job_id}", {"id": job_id, "state": state, "history_id": "h0001", **extra})


def invocation(state, **extra):
    add(f"invocations/{INVOCATION}", {"id": INVOCATION, "state": state, **extra})


def summary(populated, job_states):
    add(
        f"invocations/{INVOCATION}/jobs_summary",
        {"id": INVOCATION, "populated_state": populated, "states": job_states},
    )


@responses.activate
def test_adds_jobs_up_and_lists_each_output_once():
    shared = {"out": {"id": "c1", "src": "hdca"}}
    job(A, "ok", outputs={"out": {"id": "d1", "src": "hda"}}, output_collections=shared)
    job(B, "running", outputs={"out": {"id": "d2", "src": "hda"}}, output_collections=shared)

    # An id in either case, named twice, is one job.
    result = get_run_status_fn(job_ids=[A, B.upper(), A])

    assert result.data == {
        "state": "running",
        "history_id": "h0001",
        "job_states": {"ok": 1, "running": 1},
        "outputs": [
            {"name": "out", "id": "d1", "src": "hda"},
            {"name": "out", "id": "c1", "src": "hdca"},
            {"name": "out", "id": "d2", "src": "hda"},
        ],
        "reason": None,
    }
    assert len(responses.calls) == 2


@pytest.mark.parametrize(
    ("states", "expected"),
    [
        (["ok", "ok"], "completed"),
        (["queued", "ok"], "queued"),
        (["finishing", "queued"], "running"),
        (["deleted", "ok"], "cancelled"),
        (["deleting", "ok"], "running"),
        (["error", "deleted"], "failed"),
        (["error", "running"], "failing"),
        (["error", "paused"], "failed"),
        (["paused", "ok"], "paused"),
        (["stopped", "ok"], "completed"),
        (["stopped", "skipped"], "empty"),
    ],
)
@responses.activate
def test_state_of_a_tool_run(states, expected):
    for job_id, state in zip([A, B], states, strict=True):
        job(job_id, state)

    assert get_run_status_fn(job_ids=[A, B]).data["state"] == expected


@pytest.mark.parametrize(
    ("exit_code", "reason"),
    [(1, f"Job {A} failed with exit code 1."), (None, f"Job {A} failed.")],
)
@responses.activate
def test_names_the_job_that_failed(exit_code, reason):
    job(A, "error", exit_code=exit_code)

    assert get_run_status_fn(job_ids=[A]).data["reason"] == reason


@pytest.mark.parametrize(
    ("state", "populated", "job_states", "expected"),
    [
        ("scheduled", "ok", {"ok": 2}, "completed"),
        # Galaxy says completed for a run whose jobs failed, or never ran.
        ("completed", "ok", {"ok": 2, "error": 1}, "failed"),
        ("completed", "ok", {"skipped": 2}, "empty"),
        ("scheduled", "ok", {"running": 1, "error": 1}, "failing"),
        ("scheduled", "ok", {"paused": 1, "ok": 1}, "paused"),
        ("scheduled", "ok", {"ok": 1, "deleted": 1}, "cancelled"),
        # Steps are still to be scheduled.
        ("ready", "new", {}, "queued"),
        ("ready", "new", {"ok": 2}, "queued"),
        ("ready", "new", {"deleted": 1}, "queued"),
        # Scheduled since it was read: its steps may name sub-workflows not seen yet.
        ("ready", "ok", {}, "queued"),
        ("failed", "failed", {"running": 1}, "failing"),
        ("failed", "failed", {"ok": 1}, "failed"),
        # A step failed to expand into jobs.
        ("scheduled", "failed", {"ok": 1}, "failed"),
        ("cancelling", "new", {"error": 1, "running": 1}, "cancelling"),
        ("cancelled", "failed", {"error": 1}, "cancelled"),
    ],
)
@responses.activate
def test_state_of_a_workflow_run(state, populated, job_states, expected):
    invocation(state)
    summary(populated, job_states)

    result = get_run_status_fn(invocation_id=INVOCATION)

    assert result.data["state"] == expected
    assert result.data["job_states"] == job_states


@responses.activate
def test_a_cancellation_between_the_reads_is_not_a_failure():
    invocation("ready")
    invocation("cancelled")
    summary("failed", {"ok": 1})

    assert get_run_status_fn(invocation_id=INVOCATION).data["state"] == "cancelled"


@pytest.mark.parametrize(
    ("version", "job_states", "expected"),
    [
        ("25.1", {"ok": 1}, "unknown"),
        (None, {"ok": 1}, "unknown"),
        ("25.1", {"running": 1}, "running"),
        ("26.0", {"ok": 1}, "completed"),
    ],
)
@responses.activate
def test_sub_workflow_jobs_are_counted_from_26_0(version, job_states, expected):
    invocation("scheduled", steps=[{"subworkflow_invocation_id": "5e5e5e5e5e5e5e5e"}])
    summary("ok", job_states)
    if version:
        add("version", {"version_major": version, "version_minor": "1"})
    else:
        add("version", status=500)

    assert get_run_status_fn(invocation_id=INVOCATION).data["state"] == expected


@responses.activate
def test_gives_galaxys_reason_and_not_its_warning():
    messages = [
        {"reason": "workflow_output_not_found"},
        {"reason": "when_not_boolean", "details": "Type is: str"},
    ]
    invocation("failed", messages=messages)
    summary("failed", {})

    result = get_run_status_fn(invocation_id=INVOCATION)

    assert result.data["reason"] == "when_not_boolean: Type is: str"


@pytest.mark.parametrize(
    ("kwargs", "message"),
    [
        ({}, "takes one of invocation_id"),
        ({"invocation_id": INVOCATION, "job_ids": [A]}, "takes one of invocation_id"),
        ({"job_ids": []}, "job_ids takes 1 to 50 ids"),
        ({"job_ids": [A] * 51}, "job_ids takes 1 to 50 ids"),
        ({"job_ids": ["../histories"]}, "not a Galaxy id"),
        ({"invocation_id": "#12"}, "not a Galaxy id"),
    ],
)
@responses.activate
def test_refuses_what_it_cannot_send(kwargs, message):
    with pytest.raises(ValueError, match=message):
        get_run_status_fn(**kwargs)
    assert not responses.calls


@pytest.mark.parametrize("status", [400, 404])
@responses.activate
def test_names_the_job_galaxy_does_not_have(status):
    job(A, "ok")
    add(f"jobs/{B}", {"err_msg": "no"}, status=status)

    with pytest.raises(ValueError, match=f"Job ID '{B}' not found"):
        get_run_status_fn(job_ids=[A, B])


@pytest.mark.parametrize(
    ("body", "status"), [({"err_msg": "busy"}, 503), ({"err_msg": "Uncaught exception"}, 200)]
)
@responses.activate
def test_a_failed_read_is_not_a_failed_run(body, status):
    invocation("scheduled")
    add(f"invocations/{INVOCATION}/jobs_summary", body, status=status)

    with pytest.raises(ValueError, match="unconfirmed; check it again, and do not submit"):
        get_run_status_fn(invocation_id=INVOCATION)
