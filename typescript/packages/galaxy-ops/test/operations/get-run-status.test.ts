import { describe, it, expect } from "vitest";
import { getRunStatus } from "../../src/operations/get-run-status";
import { mockClient } from "../util/mock-client";
import { DEFAULT_POLL } from "../../src/context";
import type { GalaxyContext } from "../../src/context";
import { GalaxyConnectionError, GalaxyNotFoundError, GalaxyValidationError } from "../../src/errors";

const INVOCATION = "0123456789abcdef";
const JOB_A = "aaaaaaaaaaaaaaaa";
const JOB_B = "bbbbbbbbbbbbbbbb";

type Reply = { data?: unknown; status?: number };
/** A Galaxy that answers the paths it is given, and 404 to everything else. */
function galaxy(routes: Record<string, Reply>) {
  const asked: string[] = [];
  const client = mockClient({
    GET: (path, init) => {
      const query = init?.params?.query ? `?${new URLSearchParams(init.params.query)}` : "";
      asked.push(path + query);
      const reply = routes[path] ?? { status: 404, data: undefined };
      const status = reply.status ?? 200;
      return status < 300
        ? { data: JSON.stringify(reply.data), response: { status } }
        : { error: "{}", response: { status } };
    },
  });
  return { ctx: { client, poll: DEFAULT_POLL } as GalaxyContext, asked };
}

const job = (id: string, state: string, extra: Record<string, unknown> = {}) => ({
  id,
  state,
  tool_id: "cat1",
  history_id: "h0001",
  ...extra,
});

describe("get_run_status", () => {
  it("adds a tool run's jobs up and lists each output once", async () => {
    const { ctx } = galaxy({
      [`/api/jobs/${JOB_A}`]: { data: job(JOB_A, "ok", { outputs: { out_file1: { id: "d1", src: "hda" } } }) },
      [`/api/jobs/${JOB_B}`]: {
        data: job(JOB_B, "running", {
          outputs: { out_file1: { id: "d2", src: "hda" }, again: { id: "d1", src: "hda" } },
        }),
      },
      "/api/tools/cat1": { data: { name: "Concatenate datasets" } },
    });
    const out = await getRunStatus({ jobIds: [JOB_A, JOB_B] }, ctx);
    expect(out).toEqual({
      kind: "tool",
      id: null,
      name: "Concatenate datasets",
      state: "running",
      history_id: "h0001",
      jobs: { completed: 1, failed: 0, running: 1, queued: 0, other: 0, total: 2 },
      job_ids: [JOB_A, JOB_B],
      outputs: [
        { name: "out_file1", id: "d1", src: "hda" },
        { name: "out_file1", id: "d2", src: "hda" },
      ],
      reason: null,
    });
  });

  it("says why a failed job failed, and keeps the state when the tool's name is out of reach", async () => {
    const { ctx } = galaxy({
      [`/api/jobs/${JOB_A}`]: {
        data: job(JOB_A, "error", { exit_code: 1 }),
      },
      "/api/tools/cat1": { status: 500 },
    });
    const out = await getRunStatus({ jobIds: [JOB_A] }, ctx);
    expect(out.state).toBe("failed");
    expect(out.reason).toBe("A job exited with code 1.");
    expect(out.name).toBe("Tool run");
  });

  it.each([
    [["ok", "ok"], "completed"],
    [["queued", "ok"], "queued"],
    [["finishing", "ok"], "running"],
    [["deleted", "ok"], "failed"],
    [["stopped", "ok"], "cancelled"],
    [["skipped"], "empty"],
    [["paused"], "unknown"],
  ])("jobs in %j add up to %s", async (states, expected) => {
    const ids = [JOB_A, JOB_B].slice(0, states.length);
    const { ctx } = galaxy(Object.fromEntries(ids.map((id, n) => [`/api/jobs/${id}`, { data: job(id, states[n]!) }])));
    expect((await getRunStatus({ jobIds: ids }, ctx)).state).toBe(expected);
  });

  it("reads an invocation first, names its workflow version and counts its jobs", async () => {
    const { ctx, asked } = galaxy({
      [`/api/invocations/${INVOCATION}`]: {
        data: { id: INVOCATION, state: "scheduled", history_id: "h0001", workflow_id: "w0001", outputs: { Counts: { id: "d5", src: "hda" } } },
      },
      "/api/workflows/w0001": { data: { name: "RNA-seq QC" } },
      [`/api/invocations/${INVOCATION}/jobs_summary`]: { data: { populated_state: "ok", states: { ok: 3 } } },
    });
    const out = await getRunStatus({ runId: INVOCATION }, ctx);
    expect(out).toMatchObject({ kind: "workflow", name: "RNA-seq QC", state: "completed", outputs: [{ name: "Counts", id: "d5", src: "hda" }] });
    expect(asked).toEqual([
      `/api/invocations/${INVOCATION}`,
      "/api/workflows/w0001?instance=true",
      `/api/invocations/${INVOCATION}/jobs_summary`,
    ]);
  });

  it.each([
    ["completed", "ok", { ok: 2, error: 1 }, "failed"],
    ["scheduled", "ok", { running: 1, error: 1 }, "failed"],
    ["scheduled", "ok", { finishing: 1, ok: 1 }, "running"],
    ["scheduled", "ok", { paused: 1, ok: 1 }, "unknown"],
    ["scheduled", "new", { ok: 2 }, "queued"],
    ["completed", "ok", { ok: 1, paused: 1 }, "unknown"],
    ["completed", "ok", { skipped: 2 }, "empty"],
    ["completed", "ok", { stopped: 1 }, "cancelled"],
  ])("an invocation %s (populated %s) with jobs %j is %s, as get_invocations has it", async (state, populated, states, expected) => {
    const { ctx } = galaxy({
      [`/api/invocations/${INVOCATION}`]: { data: { id: INVOCATION, state, workflow_id: "w0001" } },
      [`/api/invocations/${INVOCATION}/jobs_summary`]: { data: { populated_state: populated, states } },
    });
    expect((await getRunStatus({ runId: INVOCATION }, ctx)).state).toBe(expected);
  });

  it("does not call a scheduling invocation completed", async () => {
    const { ctx } = galaxy({
      [`/api/invocations/${INVOCATION}`]: { data: { id: INVOCATION, state: "ready", workflow_id: "w0001" } },
      [`/api/invocations/${INVOCATION}/jobs_summary`]: { data: { populated_state: "new", states: { ok: 2 } } },
    });
    expect((await getRunStatus({ runId: INVOCATION }, ctx)).state).toBe("queued");
  });

  it("reads a tool request when kind says tool", async () => {
    const { ctx } = galaxy({
      [`/api/tool_requests/${INVOCATION}`]: {
        data: { state: "submitted", jobs: [{ id: JOB_A }], implicit_collections: [{ src: "hdca", id: "c9", output_name: "report" }] },
      },
      [`/api/jobs/${JOB_A}`]: { data: job(JOB_A, "ok", { outputs: { report: { id: "d1", src: "hda" } } }) },
    });
    const out = await getRunStatus({ runId: INVOCATION, kind: "tool" }, ctx);
    expect(out.kind).toBe("tool");
    expect(out.id).toBe(INVOCATION);
    expect(out.outputs?.[0]).toEqual({ name: "report", id: "c9", src: "hdca" });
  });

  it("asks only for the tool request when kind says tool", async () => {
    const { ctx, asked } = galaxy({
      [`/api/tool_requests/${INVOCATION}`]: { data: { state: "new", jobs: [], request: { input1: { src: "hda", id: "d1" } } } },
    });
    const out = await getRunStatus({ runId: INVOCATION, kind: "tool" }, ctx);
    expect(out.state).toBe("accepted");
    // The request holds the tool's inputs; the history comes from a job, and there is none yet.
    expect(out.history_id).toBeNull();
    expect(asked).toHaveLength(1);
  });

  it("says where the right id comes from when no invocation has this one", async () => {
    const { ctx, asked } = galaxy({ [`/api/invocations/${INVOCATION}`]: { status: 400 } });
    const err = await getRunStatus({ runId: INVOCATION }, ctx).catch((e) => e);
    expect(err).toBeInstanceOf(GalaxyNotFoundError);
    expect(err.message).toMatch(/no workflow invocation with id/);
    expect(err.http).toBeUndefined();
    expect(asked).toHaveLength(1);
  });

  it("does not fall back to an invocation when kind says tool", async () => {
    const { ctx, asked } = galaxy({ [`/api/tool_requests/${INVOCATION}`]: { status: 404 } });
    const err = await getRunStatus({ runId: INVOCATION, kind: "tool" }, ctx).catch((e) => e);
    expect(err).toBeInstanceOf(GalaxyNotFoundError);
    expect(err.message).toMatch(/no tool request with id/);
    expect(asked).toHaveLength(1);
  });

  it("names a job Galaxy does not have", async () => {
    const { ctx } = galaxy({});
    await expect(getRunStatus({ jobIds: [JOB_A] }, ctx)).rejects.toThrow(`Galaxy has no job with id '${JOB_A}'`);
  });

  it("does not report a run missing when the read failed some other way", async () => {
    const { ctx } = galaxy({ [`/api/invocations/${INVOCATION}`]: { status: 503 } });
    const err = await getRunStatus({ runId: INVOCATION }, ctx).catch((e) => e);
    expect(err).toBeInstanceOf(GalaxyConnectionError);
    expect(err.message).toMatch(/Galaxy answered HTTP 503.*do not submit it again/);
  });

  it.each([
    [{}, /neither was given/],
    [{ runId: INVOCATION, jobIds: [JOB_A] }, /not both/],
    [{ jobIds: [JOB_A], kind: "workflow" as const }, /job_ids are a tool run's jobs/],
    [{ jobIds: Array(101).fill(JOB_A) }, /at most 100 jobs at once; 101 were given/],
    [{ runId: "#12" }, /looks like a history item number/],
    [{ jobIds: ["../histories"] }, /is not a Galaxy id/],
  ])("refuses %j before anything is sent", async (input, message) => {
    const { ctx, asked } = galaxy({});
    const err = await getRunStatus(input, ctx).catch((e) => e);
    expect(err).toBeInstanceOf(GalaxyValidationError);
    expect(err.message).toMatch(message);
    expect(asked).toEqual([]);
  });
});
