"""get_run_status: one read of a run you started, added up to one state."""

import pytest
import requests
import responses

from galaxy_mcp.server import galaxy_state
from tests.test_helpers import get_run_status_fn

BASE = "http://localhost:8080"
INVOCATION = "0123456789abcdef"
REQUEST = "fedcba9876543210"
JOB_A = "aaaaaaaaaaaaaaaa"
JOB_B = "bbbbbbbbbbbbbbbb"


@pytest.fixture(autouse=True)
def connected():
    galaxy_state["connected"] = True
    galaxy_state["gi"] = type("MockGI", (), {})()
    galaxy_state["url"] = f"{BASE}/"
    galaxy_state["api_key"] = "test_key"
    yield
    galaxy_state["connected"] = False
    galaxy_state["gi"] = None


def job(job_id, state, **extra):
    return {"id": job_id, "state": state, "tool_id": "cat1", "history_id": "h0001", **extra}


def add(path, body=None, status=200, **kwargs):
    responses.add(responses.GET, f"{BASE}/api/{path}", json=body, status=status, **kwargs)


class TestToolRunByJobs:
    @responses.activate
    def test_adds_the_jobs_up_and_lists_their_outputs_once(self):
        add(f"jobs/{JOB_A}", job(JOB_A, "ok", outputs={"out_file1": {"id": "d1", "src": "hda"}}))
        add(
            f"jobs/{JOB_B}",
            job(
                JOB_B,
                "running",
                outputs={
                    "out_file1": {"id": "d2", "src": "hda"},
                    "again": {"id": "d1", "src": "hda"},
                },
            ),
        )
        add("tools/cat1", {"id": "cat1", "name": "Concatenate datasets"})

        result = get_run_status_fn(job_ids=[JOB_A, JOB_B])

        assert result.data == {
            "kind": "tool",
            "id": None,
            "name": "Concatenate datasets",
            "state": "running",
            "history_id": "h0001",
            "jobs": {
                "completed": 1,
                "failed": 0,
                "running": 1,
                "queued": 0,
                "other": 0,
                "total": 2,
            },
            "job_ids": [JOB_A, JOB_B],
            "outputs": [
                {"name": "out_file1", "id": "d1", "src": "hda"},
                {"name": "out_file1", "id": "d2", "src": "hda"},
            ],
            "reason": None,
        }
        assert result.message.startswith("The run is in progress.")

    @responses.activate
    def test_a_failed_job_says_why_from_its_record(self):
        add(f"jobs/{JOB_A}", job(JOB_A, "error", exit_code=1))
        add("tools/cat1", status=500)

        result = get_run_status_fn(job_ids=[JOB_A])

        assert result.data["state"] == "failed"
        assert result.data["reason"] == "A job exited with code 1."
        # A tool that will not give its name leaves the state as read.
        assert result.data["name"] == "Tool run"

    @responses.activate
    def test_a_failed_job_without_an_exit_code_gives_no_reason(self):
        add(f"jobs/{JOB_A}", job(JOB_A, "error", exit_code=None))
        add("tools/cat1", {"name": "Concatenate datasets"})

        result = get_run_status_fn(job_ids=[JOB_A])

        assert result.data["state"] == "failed"
        assert result.data["reason"] is None

    @pytest.mark.parametrize(
        ("states", "expected"),
        [
            (["ok", "ok"], "completed"),
            (["queued", "ok"], "queued"),
            (["finishing", "ok"], "running"),
            (["deleted", "ok"], "failed"),
            (["stopped", "ok"], "cancelled"),
            (["skipped"], "empty"),
            (["paused"], "unknown"),
        ],
    )
    @responses.activate
    def test_states_add_up(self, states, expected):
        ids = [JOB_A, JOB_B][: len(states)]
        for job_id, state in zip(ids, states, strict=True):
            add(f"jobs/{job_id}", job(job_id, state))
        add("tools/cat1", {"name": "Concatenate datasets"})

        assert get_run_status_fn(job_ids=ids).data["state"] == expected

    @pytest.mark.parametrize("status", [400, 404])
    @responses.activate
    def test_a_job_galaxy_does_not_have_is_named(self, status):
        add(f"jobs/{JOB_A}", {"err_msg": "no"}, status=status)

        with pytest.raises(ValueError, match=f"Galaxy has no job with id '{JOB_A}'"):
            get_run_status_fn(job_ids=[JOB_A])

    def test_job_ids_with_kind_workflow_are_refused(self):
        with pytest.raises(ValueError, match="job_ids are a tool run's jobs"):
            get_run_status_fn(job_ids=[JOB_A], kind="workflow")

    def test_too_many_jobs_are_refused(self):
        with pytest.raises(ValueError, match="at most 100 jobs at once; 101 were given"):
            get_run_status_fn(job_ids=[JOB_A] * 101)


class TestWorkflowRun:
    def invocation(self, state, **extra):
        return {
            "id": INVOCATION,
            "state": state,
            "history_id": "h0001",
            "workflow_id": "w0001",
            **extra,
        }

    @responses.activate
    def test_reads_an_invocation_first_and_counts_its_jobs(self):
        add(
            f"invocations/{INVOCATION}",
            self.invocation(
                "scheduled",
                outputs={"Counts table": {"id": "d5", "src": "hda"}},
                output_collections={"Trimmed reads": {"id": "c2", "src": "hdca"}},
            ),
        )
        add("workflows/w0001", {"name": "RNA-seq QC"})
        add(
            f"invocations/{INVOCATION}/jobs_summary", {"populated_state": "ok", "states": {"ok": 3}}
        )

        result = get_run_status_fn(run_id=INVOCATION)

        assert result.data["kind"] == "workflow"
        assert result.data["name"] == "RNA-seq QC"
        assert result.data["state"] == "completed"
        assert result.data["jobs"]["total"] == 3
        assert result.data["outputs"] == [
            {"name": "Counts table", "id": "d5", "src": "hda"},
            {"name": "Trimmed reads", "id": "c2", "src": "hdca"},
        ]
        # The workflow's name is asked of the version the invocation ran.
        assert responses.calls[1].request.url.endswith("/api/workflows/w0001?instance=true")
        assert len(responses.calls) == 3

    @pytest.mark.parametrize(
        ("state", "populated", "job_states", "expected"),
        [
            # Galaxy 26.x says completed for a run whose jobs failed; get_invocations says failed.
            ("completed", "ok", {"ok": 2, "error": 1}, "failed"),
            ("scheduled", "ok", {"running": 1, "error": 1}, "failed"),
            ("scheduled", "ok", {"finishing": 1, "ok": 1}, "running"),
            ("scheduled", "ok", {"paused": 1, "ok": 1}, "unknown"),
            ("scheduled", "new", {"ok": 2}, "queued"),
            # Galaxy's own "completed" is not a success when nothing came back ok.
            ("completed", "ok", {"ok": 1, "paused": 1}, "unknown"),
            ("completed", "ok", {"skipped": 2}, "empty"),
            ("completed", "ok", {"stopped": 1}, "cancelled"),
        ],
    )
    @responses.activate
    def test_agrees_with_get_invocations_outcome(self, state, populated, job_states, expected):
        add(f"invocations/{INVOCATION}", self.invocation(state))
        add("workflows/w0001", {"name": "RNA-seq QC"})
        add(
            f"invocations/{INVOCATION}/jobs_summary",
            {"populated_state": populated, "states": job_states},
        )

        assert get_run_status_fn(run_id=INVOCATION).data["state"] == expected

    @responses.activate
    def test_scheduling_alone_is_not_completion(self):
        add(f"invocations/{INVOCATION}", self.invocation("ready"))
        add("workflows/w0001", {"name": "RNA-seq QC"})
        add(
            f"invocations/{INVOCATION}/jobs_summary",
            {"populated_state": "new", "states": {"ok": 2}},
        )

        assert get_run_status_fn(run_id=INVOCATION).data["state"] == "queued"

    @responses.activate
    def test_a_failed_invocation_gives_galaxy_s_reason(self):
        add(
            f"invocations/{INVOCATION}",
            self.invocation(
                "failed",
                messages=[
                    {"reason": "when_not_boolean", "workflow_step_id": 2, "details": "Type is: str"}
                ],
            ),
        )
        add("workflows/w0001", {"name": "RNA-seq QC"})

        result = get_run_status_fn(run_id=INVOCATION)

        assert result.data["state"] == "failed"
        assert result.data["reason"] == "when not boolean: Type is: str"

    @responses.activate
    def test_cancelling_is_still_running(self):
        add(f"invocations/{INVOCATION}", self.invocation("cancelling"))
        add("workflows/w0001", {"name": "RNA-seq QC"})
        add(
            f"invocations/{INVOCATION}/jobs_summary", {"populated_state": "ok", "states": {"ok": 1}}
        )

        result = get_run_status_fn(run_id=INVOCATION)

        assert result.data["state"] == "running"
        assert "Cancellation was requested" in result.data["reason"]


class TestKinds:
    @responses.activate
    def test_kind_tool_reads_a_tool_request(self):
        add(
            f"tool_requests/{REQUEST}",
            {
                "state": "submitted",
                "jobs": [{"id": JOB_A}],
                "implicit_collections": [{"src": "hdca", "id": "c9", "output_name": "report"}],
            },
        )
        add(f"jobs/{JOB_A}", job(JOB_A, "ok", outputs={"report": {"id": "d1", "src": "hda"}}))
        add("tools/cat1", {"name": "Concatenate datasets"})

        result = get_run_status_fn(run_id=REQUEST, kind="tool")

        assert result.data["kind"] == "tool"
        assert result.data["id"] == REQUEST
        assert result.data["state"] == "completed"
        assert result.data["outputs"][0] == {"name": "report", "id": "c9", "src": "hdca"}

    @responses.activate
    def test_kind_tool_asks_only_for_the_tool_request(self):
        add(
            f"tool_requests/{REQUEST}",
            {"state": "new", "jobs": [], "request": {"input1": {"src": "hda", "id": "d1"}}},
        )

        result = get_run_status_fn(run_id=REQUEST, kind="tool")

        assert result.data["state"] == "accepted"
        # The request holds the tool's inputs; the history comes from a job, and there is none.
        assert result.data["history_id"] is None
        assert len(responses.calls) == 1

    @responses.activate
    def test_a_failed_tool_request_says_why(self):
        add(
            f"tool_requests/{REQUEST}",
            {
                "state": "failed",
                "jobs": [],
                "state_message": {"err_msg": "Parameter 'x' is required"},
            },
        )

        result = get_run_status_fn(run_id=REQUEST, kind="tool")

        assert result.data["state"] == "failed"
        assert result.data["reason"] == "Parameter 'x' is required"

    @responses.activate
    def test_an_id_that_names_no_invocation_is_not_tried_as_a_tool_request(self):
        add(f"invocations/{INVOCATION}", {"err_msg": "no"}, status=400)

        with pytest.raises(ValueError, match="no workflow invocation with id"):
            get_run_status_fn(run_id=INVOCATION)
        assert len(responses.calls) == 1

    @responses.activate
    def test_kind_tool_does_not_fall_back_to_an_invocation(self):
        add(f"tool_requests/{INVOCATION}", {"err_msg": "no"}, status=404)

        with pytest.raises(ValueError, match="no tool request with id"):
            get_run_status_fn(run_id=INVOCATION, kind="tool")
        assert len(responses.calls) == 1


class TestRefusals:
    @pytest.mark.parametrize("value", ["5", "#12"])
    def test_a_hid_is_refused_before_anything_is_sent(self, value):
        with pytest.raises(ValueError, match="looks like a history item number"):
            get_run_status_fn(run_id=value)

    def test_a_non_id_is_refused(self):
        with pytest.raises(ValueError, match="'../histories' is not a Galaxy id"):
            get_run_status_fn(job_ids=["../histories"])

    def test_neither_or_both_are_refused(self):
        with pytest.raises(ValueError, match="neither was given"):
            get_run_status_fn()
        with pytest.raises(ValueError, match="not both"):
            get_run_status_fn(run_id=INVOCATION, job_ids=[JOB_A])

    @responses.activate
    def test_a_read_that_fails_otherwise_is_not_a_missing_run(self):
        add(f"invocations/{INVOCATION}", {"err_msg": "busy"}, status=503)

        with pytest.raises(ValueError, match="Galaxy answered HTTP 503.*do not submit it again"):
            get_run_status_fn(run_id=INVOCATION)

    @responses.activate
    def test_a_request_that_never_completes(self):
        responses.add(
            responses.GET, f"{BASE}/api/jobs/{JOB_A}", body=requests.ConnectionError("down")
        )

        with pytest.raises(ValueError, match="the request to Galaxy did not complete"):
            get_run_status_fn(job_ids=[JOB_A])
