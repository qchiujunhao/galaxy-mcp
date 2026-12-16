import { describe, expect, it } from "vitest";
import { getRunStatus } from "../../src/operations/get-run-status";
import { DEFAULT_POLL, type GalaxyContext } from "../../src/context";
import { GalaxyNotFoundError, GalaxyValidationError } from "../../src/errors";
import { parseGalaxyVersion } from "../../src/version";
import { mockClient } from "../util/mock-client";

const INVOCATION = "0123456789abcdef";
const A = "aaaaaaaaaaaaaaaa";
const B = "bbbbbbbbbbbbbbbb";

/** A Galaxy that answers each path with its replies in turn, the last one again and again. */
function galaxy(routes: Record<string, unknown[]>, version?: string) {
  const asked: string[] = [];
  const client = mockClient({
    GET: (template, init) => {
      const path = template.replace(/\{(\w+)\}/g, (_: string, key: string) => init.params.path[key]);
      asked.push(path);
      const replies = routes[path] ?? [404];
      const reply = replies.length > 1 ? replies.shift() : replies[0];
      return typeof reply === "number"
        ? { error: "{}", response: { status: reply } }
        : { data: reply, response: { status: 200 } };
    },
  });
  const galaxyVersion = async () => ({ version: version ? parseGalaxyVersion(version) : undefined });
  return { ctx: { client, poll: DEFAULT_POLL, galaxyVersion } as unknown as GalaxyContext, asked };
}

const job = (id: string, state: string, extra = {}) => ({ id, state, history_id: "h0001", ...extra });
const workflow = (state: string | string[], populated: string, states: Record<string, number>, extra = {}) => ({
  [`/api/invocations/${INVOCATION}`]: [state].flat().map((s) => ({ id: INVOCATION, state: s, ...extra })),
  [`/api/invocations/${INVOCATION}/jobs_summary`]: [{ id: INVOCATION, populated_state: populated, states }],
});

describe("get_run_status", () => {
  it("adds a tool run's jobs up and lists each output once", async () => {
    const shared = { out: { id: "c1", src: "hdca" } };
    const { ctx, asked } = galaxy({
      [`/api/jobs/${A}`]: [job(A, "ok", { outputs: { out: { id: "d1", src: "hda" } }, output_collections: shared })],
      [`/api/jobs/${B}`]: [job(B, "running", { outputs: { out: { id: "d2", src: "hda" } }, output_collections: shared })],
    });
    // An id in either case, named twice, is one job.
    expect(await getRunStatus({ jobIds: [A, B.toUpperCase(), A] }, ctx)).toEqual({
      state: "running",
      history_id: "h0001",
      job_states: { ok: 1, running: 1 },
      outputs: [
        { name: "out", id: "d1", src: "hda" },
        { name: "out", id: "c1", src: "hdca" },
        { name: "out", id: "d2", src: "hda" },
      ],
      reason: null,
    });
    expect(asked).toHaveLength(2);
  });

  it.each([
    [["ok", "ok"], "completed"],
    [["queued", "ok"], "queued"],
    [["finishing", "queued"], "running"],
    [["deleted", "ok"], "cancelled"],
    [["deleting", "ok"], "running"],
    [["error", "deleted"], "failed"],
    [["error", "running"], "failing"],
    [["error", "paused"], "failed"],
    [["paused", "ok"], "paused"],
    [["stopped", "ok"], "completed"],
    [["stopped", "skipped"], "empty"],
  ])("calls a tool run of %j %s", async ([a, b], expected) => {
    const { ctx } = galaxy({ [`/api/jobs/${A}`]: [job(A, a!)], [`/api/jobs/${B}`]: [job(B, b!)] });
    expect((await getRunStatus({ jobIds: [A, B] }, ctx)).state).toBe(expected);
  });

  it.each([
    ["scheduled", "ok", { ok: 2 }, "completed"],
    ["completed", "ok", { ok: 2, error: 1 }, "failed"],
    ["completed", "ok", { skipped: 2 }, "empty"],
    ["scheduled", "ok", { running: 1, error: 1 }, "failing"],
    ["scheduled", "ok", { paused: 1, ok: 1 }, "paused"],
    ["scheduled", "ok", { ok: 1, deleted: 1 }, "cancelled"],
    ["ready", "new", {}, "queued"],
    ["ready", "new", { ok: 2 }, "queued"],
    ["ready", "new", { deleted: 1 }, "queued"],
    ["ready", "ok", {}, "queued"],
    ["failed", "failed", { running: 1 }, "failing"],
    ["failed", "failed", { ok: 1 }, "failed"],
    ["scheduled", "failed", { ok: 1 }, "failed"],
    ["cancelling", "new", { error: 1, running: 1 }, "cancelling"],
    ["cancelled", "failed", { error: 1 }, "cancelled"],
  ])("calls a workflow run that is %s, populated %s, with %j %s", async (state, populated, states, expected) => {
    const { ctx } = galaxy(workflow(state, populated, states as Record<string, number>));
    expect(await getRunStatus({ invocationId: INVOCATION }, ctx)).toMatchObject({ state: expected, job_states: states });
  });

  it("does not call a cancellation between the reads a failure", async () => {
    const { ctx } = galaxy(workflow(["ready", "cancelled"], "failed", { ok: 1 }));
    expect((await getRunStatus({ invocationId: INVOCATION }, ctx)).state).toBe("cancelled");
  });

  it.each([
    ["25.1", { ok: 1 }, "unknown"],
    [undefined, { ok: 1 }, "unknown"],
    ["25.1", { running: 1 }, "running"],
    ["26.0", { ok: 1 }, "completed"],
  ])("on Galaxy %s, calls a run with a sub-workflow and %j %s", async (version, states, expected) => {
    const steps = [{ subworkflow_invocation_id: "5e5e5e5e5e5e5e5e" }];
    const { ctx } = galaxy(workflow("scheduled", "ok", states as Record<string, number>, { steps }), version);
    expect((await getRunStatus({ invocationId: INVOCATION }, ctx)).state).toBe(expected);
  });

  it.each([
    [{}, GalaxyValidationError, "takes one of invocation_id"],
    [{ invocationId: INVOCATION, jobIds: [A] }, GalaxyValidationError, "takes one of invocation_id"],
    [{ jobIds: [] }, GalaxyValidationError, "job_ids takes 1 to 50 ids"],
    [{ jobIds: Array(51).fill(A) }, GalaxyValidationError, "job_ids takes 1 to 50 ids"],
    [{ jobIds: ["../histories"] }, GalaxyNotFoundError, "not a Galaxy id"],
    [{ invocationId: "#12" }, GalaxyNotFoundError, "not a Galaxy id"],
  ])("refuses %j before anything is sent", async (given, kind, message) => {
    const { ctx, asked } = galaxy({});
    const err = await getRunStatus(given, ctx).catch((e) => e);
    expect(err).toBeInstanceOf(kind);
    expect(err.message).toContain(message);
    expect(asked).toEqual([]);
  });

  it.each([400, 404])("names the job Galaxy answers %s for", async (status) => {
    const { ctx } = galaxy({ [`/api/jobs/${A}`]: [job(A, "ok")], [`/api/jobs/${B}`]: [status] });
    const err = await getRunStatus({ jobIds: [A, B] }, ctx).catch((e) => e);
    expect(err).toBeInstanceOf(GalaxyNotFoundError);
    expect(err.message).toContain(`Job ID '${B}' not found`);
  });

  it("does not call a reply that is not the summary a failed run", async () => {
    const { ctx } = galaxy({
      ...workflow("scheduled", "ok", {}),
      [`/api/invocations/${INVOCATION}/jobs_summary`]: [{ err_msg: "Uncaught exception" }],
    });
    await expect(getRunStatus({ invocationId: INVOCATION }, ctx)).rejects.toThrow("do not submit it again");
  });
});
