import { z as statusZ } from "zod";
import type { GalaxyContext } from "../context";
import { fetchToolRequestStatus, type ToolRequestStatus } from "../execute-tool-request";
import { register } from "./registry";
import type { AnyOperation, Operation } from "./types";

const statusInput = { toolRequestId: statusZ.string().describe("Previously accepted tool request id") };

export const getToolRequestStatusOp: Operation<typeof statusInput, ToolRequestStatus> = {
  name: "get_tool_request_status",
  domain: "jobs",
  summary: "Read an accepted tool request and its jobs once, without resubmitting or waiting. Only state 'ok' means all spawned jobs completed successfully. State 'empty' is terminal: no jobs were created and no analysis ran.",
  input: statusInput,
  run: (i, ctx) => fetchToolRequestStatus(i.toolRequestId, ctx),
  project: (o) => ({ message: o.state === "empty"
    ? `Tool request ${o.toolRequestId}: no jobs were created; no analysis ran.`
    : `Tool request ${o.toolRequestId}: ${o.state} (${o.jobs.length} job(s))` }),
};

register(getToolRequestStatusOp as AnyOperation);

export const getToolRequestStatus = (i: { toolRequestId: string }, ctx: GalaxyContext) => getToolRequestStatusOp.run(i, ctx);
