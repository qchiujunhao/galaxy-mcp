import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createGalaxyContext } from "../src/context";
import { runTool, runToolOp } from "../src/operations/run-tool";
import { nestedInputs } from "../src/tool-request";

const reads = { src: "hda", id: "f2db41e1fa331b3e" };
const pairs = { src: "hdca", id: "c0ffeec0ffeec0ff" };
const contract = JSON.parse(
  readFileSync(new URL("../../../../contract/tool-request-inputs.json", import.meta.url), "utf8"),
) as { tool: Record<string, unknown>; cases: { flat: Record<string, unknown>; nested: unknown }[] };
const tree = contract.tool;

describe("nestedInputs", () => {
  it.each(contract.cases)("$flat", ({ flat, nested }) => {
    expect(nestedInputs(tree, flat)).toEqual(nested);
  });
});

const pair = { id: "c2", elements: [{ object: { id: "d1" } }, { object: { id: "d2" } }] };
const job = {
  id: "j1",
  state: "new",
  outputs: { out: { src: "hda", id: "d1" } },
  output_collections: { list: { src: "hdca", id: "c1" } },
};

/** A Galaxy that answers from a table of paths, and what was posted to it. */
function galaxy(config: object, request: object = {}, states = ["new", "submitted"]) {
  const posted: { path: string; body: Record<string, unknown> }[] = [];
  const answers: Record<string, () => unknown> = {
    "/api/version": () => ({ version_major: "26.2" }),
    "/api/configuration": () => config,
    "/api/tools/trim": () => tree,
    "/api/tools": () => ({ jobs: [{ id: "j1" }], outputs: [] }),
    "/api/jobs": () => ({ tool_request_id: "r1" }),
    "GET /api/jobs": () => [{ id: "j2", state: "new", handler: "main" }, { id: "j1", state: "new" }],
    "/api/tool_requests/r1/state": () => (states.length > 1 ? states.shift() : states[0] ?? null),
    "/api/tool_requests/r1": () => ({
      id: "r1", state: states.at(-1), state_message: null, jobs: [], implicit_collections: [], ...request,
    }),
    "/api/jobs/j1": () => job,
    "/api/datasets/d1": () => ({ id: "d1", state: "new" }),
    "/api/dataset_collections/c1": () => ({ id: "c1", elements: [{ object: pair }] }),
  };
  const ctx = createGalaxyContext({
    baseUrl: "http://tool-request-test.invalid",
    apiKey: "notakey",
    fetchImpl: async (input, init) => {
      const sent = new Request(input as Request, init);
      const { pathname } = new URL(sent.url);
      if (sent.method === "POST") posted.push({ path: pathname, body: await sent.json() });
      const answer = answers[`${sent.method} ${pathname}`] ?? answers[pathname];
      return answer ? Response.json(answer()) : Response.json({ err_msg: "not here" }, { status: 404 });
    },
  });
  return { ctx, posted };
}
const on = { enable_tool_requests: true, enable_celery_tasks: true };
const run = (inputs: Record<string, unknown>) => ({ toolId: "trim", historyId: "h1", inputs });

describe("run_tool on a Galaxy that takes tool requests", () => {
  it("submits nested inputs and answers as before", async () => {
    const { ctx, posted } = galaxy(on, { jobs: [{ src: "job", id: "j1" }] });
    const reply = await runTool(run({ reads, "adv|seed": "3" }), ctx);
    expect(posted.map((p) => p.path)).toEqual(["/api/jobs"]);
    expect(posted[0]!.body).toMatchObject({ inputs: { reads, adv: { seed: 3 } }, tool_version: "2.0" });
    expect(reply).toEqual({
      tool_request_id: "r1",
      jobs: [{ id: "j1", state: "new", tool_version: "2.0" }],
      outputs: [{ id: "d1", state: "new", output_name: "out" }],
      output_collections: [{ id: "c1", elements: [{ object: pair }], output_name: "list" }],
      implicit_collections: [],
    });
  });

  it("reads a mapped run's outputs off the collection", async () => {
    const { ctx } = galaxy(on, {
      jobs: [{ src: "job", id: "j1" }, { src: "job", id: "j2" }],
      implicit_collections: [{ src: "hdca", id: "c1", output_name: "out" }],
    });
    const reply = await runTool(run({ reads: { batch: true, values: [pairs] } }), ctx);
    expect(reply.jobs).toEqual([
      { id: "j1", state: "new", tool_version: "2.0" },
      { id: "j2", state: "new", tool_version: "2.0" },
    ]);
    expect(reply.outputs).toEqual([{ id: "d1", output_name: "out" }, { id: "d2", output_name: "out" }]);
    expect(reply.implicit_collections).toHaveLength(1);
  });

  it("throws what the worker said when the request fails there", async () => {
    const { ctx } = galaxy(on, { state_message: { err_msg: "Parameter 'lines': too many" } }, ["failed"]);
    await expect(runTool(run({ lines: 5 }), ctx)).rejects.toThrow("Parameter 'lines': too many");
  });

  it("does not call a run failed when a read after submitting fails", async () => {
    const { ctx, posted } = galaxy(on, {}, []);
    const reply = await runTool(run({ lines: 5 }), ctx);
    expect(posted).toHaveLength(1);
    expect(reply).toMatchObject({ tool_request_id: "r1", jobs: [] });
    expect(runToolOp.project!(reply, run({ lines: 5 }), undefined as never)).toMatchObject({
      message: expect.stringContaining("Do not submit it again"),
    });
  });

  it("calls a request that made no job a failed run", async () => {
    const { ctx } = galaxy(on);
    await expect(runTool(run({ lines: 5 }), ctx)).rejects.toThrow("Galaxy made no job for it");
  });

  it("still reports a job it cannot read", async () => {
    const { ctx } = galaxy(on, { jobs: [{ src: "job", id: "j1" }, { src: "job", id: "gone" }] });
    const reply = await runTool(run({ reads }), ctx);
    expect(reply.jobs).toMatchObject([{ id: "j1" }, { id: "gone" }]);
    expect(reply["incomplete"]).toBe(true);
  });

  it("keeps the old endpoint for inputs only that one can run", async () => {
    const { ctx, posted } = galaxy(on);
    await runTool(run({ lines: 5, use_cached_job: true }), ctx);
    expect(posted.map((p) => p.path)).toEqual(["/api/tools"]);
  });

  it.each([{}, { enable_celery_tasks: true }, { ...on, enable_tool_requests: false }, { ...on, enable_celery_tasks: false }])(
    "keeps the old endpoint for %j",
    async (config) => {
      const { ctx, posted } = galaxy(config);
      await runTool(run({ lines: "5" }), ctx);
      expect(posted.map((p) => p.path)).toEqual(["/api/tools"]);
    },
  );
});
