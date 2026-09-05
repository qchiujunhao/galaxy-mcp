import { describe, it, expect } from "vitest";
import { buildInputTemplate, summarizeToolInputs } from "../src/tool-inputs";
import { submitTool, submitToolOp, runToolOp } from "../src/operations/run-tool";
import { getToolRequestStatus, getToolRequestStatusOp } from "../src/operations/get-tool-request-status";
import { runWithEnvelope } from "../src/operations/registry";
import { DEFAULT_POLL, type GalaxyContext } from "../src/context";
import { mockClient } from "./util/mock-client";

const args = { toolId: "example", historyId: "h1", inputs: {} };
const poll = { ...DEFAULT_POLL, intervalMs: 0, timeoutMs: 0 };

describe("nested tool input contract", () => {
  it("preserves numeric defaults, bounds, booleans, selected branches and repeat counts", () => {
    const inputs = [
      { name: "count", type: "integer", value: "7", min: 2, max: 10 },
      { name: "bounded", type: "integer", min: 2, max: 10 },
      { name: "negative", type: "float", max: -0.5 },
      { name: "zero", type: "integer", value: 0 },
      { name: "optional", type: "integer", value: null, optional: true },
      { name: "settings", type: "section", inputs: [{ name: "enabled", type: "boolean", value: true }] },
      { name: "groups", type: "repeat", min: 2, default: 2, inputs: [{ name: "text", type: "text", value: "" }] },
      { name: "mode", type: "conditional", test_param: { name: "kind", type: "select", options: [["A", "a", false], ["B", "b", true]] }, cases: [{ value: "a", inputs: [] }, { value: "b", inputs: [{ name: "scale", type: "float", value: "0.25" }] }] },
      { name: "boolean_branch", type: "conditional", test_param: { name: "enabled", type: "boolean", value: true }, cases: [{ value: "false", inputs: [] }, { value: "true", inputs: [{ name: "count", type: "integer", value: 3 }] }] },
    ];
    expect(buildInputTemplate(inputs)).toEqual({ count: 7, bounded: 2, negative: -0.5, zero: 0, optional: null, settings: { enabled: true }, groups: [{ text: "" }, { text: "" }], mode: { kind: "b", scale: 0.25 }, boolean_branch: { enabled: true, count: 3 } });
    expect(summarizeToolInputs(inputs)[0]).toMatchObject({ value: "7", min: 2, max: 10 });
  });

  it("round-trips nested template inputs to the typed submission without polling", async () => {
    const inputs = buildInputTemplate([{ name: "settings", type: "section", inputs: [{ name: "count", type: "integer", value: 7, min: 2, max: 10 }] }]);
    let posts = 0;
    const ctx: GalaxyContext = { poll, client: mockClient({
      POST: (path, init) => {
        posts++;
        expect(path).toBe("/api/jobs");
        expect(init.body).toMatchObject({ strict: true, inputs: { settings: { count: 7 } } });
        return { data: { tool_request_id: "tr1" }, response: { status: 200 } };
      },
      GET: () => { throw new Error("Submission must not poll"); },
    }) };
    expect(await submitTool({ ...args, inputs }, ctx)).toEqual({ toolRequestId: "tr1", toolId: "example", historyId: "h1", state: "accepted" });
    expect(posts).toBe(1);
  });

  it("represents multiple datasets as arrays and allows zero repeats", () => {
    expect(buildInputTemplate([
      { name: "files", type: "data", multiple: true },
      { name: "extra", type: "repeat", default: 0, inputs: [] },
      { name: "disabled", type: "repeat", max: 0, inputs: [] },
    ])).toEqual({ files: [{ src: "hda", id: "<dataset_id>" }], extra: [], disabled: [] });
  });

  it.each([true, false])("selects custom boolean case values while preserving the boolean selector (%s)", (value) => {
    const inputs = [{
      name: "conditional", type: "conditional",
      test_param: { name: "enabled", type: "boolean", value, truevalue: "a_value_that_is_t", falsevalue: "a_value_that_is_f" },
      cases: [
        { value: "a_value_that_is_t", inputs: [{ name: "true_branch", type: "integer", value: 7 }] },
        { value: "a_value_that_is_f", inputs: [{ name: "false_branch", type: "integer", value: 3 }] },
      ],
    }];
    expect(buildInputTemplate(inputs)).toEqual({ conditional: { enabled: value, ...(value ? { true_branch: 7 } : { false_branch: 3 }) } });
    expect(summarizeToolInputs(inputs)[0]).toMatchObject({ selector: { value, truevalue: "a_value_that_is_t", falsevalue: "a_value_that_is_f" } });
  });
});

describe("accepted request recovery", () => {
  it.each([undefined, null, "", "   ", 42])("does not claim acceptance without a valid request handle (%j)", async (toolRequestId) => {
    let posts = 0;
    const ctx: GalaxyContext = { poll, client: mockClient({
      POST: () => { posts++; return { data: { tool_request_id: toolRequestId }, response: { status: 200 } }; },
      GET: () => { throw new Error("Unknown submission must not be polled"); },
    }) };
    const result = await runWithEnvelope(submitToolOp, args, ctx);
    expect(result).toMatchObject({ success: false, errorKind: "unknown" });
    expect(result.message).toContain("submission outcome unknown; do not resubmit automatically");
    expect(result.message).toContain("tool example in history h1");
    expect(result).not.toHaveProperty("recovery");
    expect(posts).toBe(1);
  });

  it("keeps the accepted handle in the envelope when request polling returns 503", async () => {
    let posts = 0;
    const ctx: GalaxyContext = { poll, client: mockClient({
      POST: () => { posts++; return { data: { tool_request_id: "tr1" }, response: { status: 200 } }; },
      GET: () => ({ error: { err_msg: "unavailable" }, response: { status: 503 } }),
    }) };
    const result = await runWithEnvelope(runToolOp, args, ctx);
    expect(result).toMatchObject({ success: false, errorKind: "connection", recovery: { toolRequestId: "tr1", toolId: "example", historyId: "h1", jobIds: [] } });
    expect(posts).toBe(1);
  });

  it("keeps every spawned job id when job polling fails", async () => {
    const ctx: GalaxyContext = { poll, client: mockClient({
      POST: () => ({ data: { tool_request_id: "tr1" }, response: { status: 200 } }),
      GET: (path) => path.endsWith("/state")
        ? { data: "submitted", response: { status: 200 } }
        : path === "/api/tool_requests/{id}"
          ? { data: { state: "submitted", jobs: [{ id: "j1" }, { id: "j2" }] }, response: { status: 200 } }
          : { error: { err_msg: "unavailable" }, response: { status: 503 } },
    }) };
    expect(await runWithEnvelope(runToolOp, args, ctx)).toMatchObject({ success: false, recovery: { toolRequestId: "tr1", jobIds: ["j1", "j2"] } });
  });

  it("preserves the handle when tracking is aborted after acceptance", async () => {
    const controller = new AbortController();
    const ctx: GalaxyContext = { poll, signal: controller.signal, client: mockClient({
      POST: () => { controller.abort(); return { data: { tool_request_id: "tr1" }, response: { status: 200 } }; },
      GET: () => { throw new Error("Must not poll after abort"); },
    }) };
    expect(await runWithEnvelope(runToolOp, args, ctx)).toMatchObject({ success: false, message: "aborted", recovery: { toolRequestId: "tr1", historyId: "h1" } });
  });

  it("does not claim acceptance when submission is rejected", async () => {
    const ctx: GalaxyContext = { poll, client: mockClient({
      POST: () => ({ error: {}, response: { status: 403 } }),
    }) };
    const result = await runWithEnvelope(runToolOp, args, ctx);
    expect(result).toMatchObject({ success: false, errorKind: "auth" });
    expect(result).not.toHaveProperty("recovery");
  });

  it.each([
    ["new", [], "pending"], ["submitted", [], "empty"],
    ["submitted", ["running", "ok"], "pending"], ["submitted", ["ok", "ok"], "ok"],
    ["submitted", ["ok", "error"], "error"], ["failed", [], "error"],
  ])("reads %s request with jobs %j as %s without submitting", async (requestState, states, expected) => {
    const jobStates = states as string[];
    const ctx: GalaxyContext = { poll, client: mockClient({
      POST: () => { throw new Error("Status must not resubmit"); },
      GET: (path, init) => path === "/api/tool_requests/{id}"
        ? { data: { state: requestState, jobs: jobStates.map((_, index) => ({ id: `j${index}` })), implicit_collections: [] }, response: { status: 200 } }
        : { data: { id: init.params.path.job_id, state: jobStates[Number(init.params.path.job_id.slice(1))], outputs: { output: { id: "d1", src: "hda" } } }, response: { status: 200 } },
    }) };
    const result = await getToolRequestStatus({ toolRequestId: "tr1" }, ctx);
    expect(result.state).toBe(expected);
    expect(result.toolRequestId).toBe("tr1");
    expect(result.jobs).toHaveLength(jobStates.length);
    if (jobStates.length) expect(result.jobs[0]).toHaveProperty("outputs.output.id", "d1");
    if (expected === "empty") expect(getToolRequestStatusOp.project!(result, { toolRequestId: "tr1" }).message).toContain("no jobs were created; no analysis ran");
  });
});
