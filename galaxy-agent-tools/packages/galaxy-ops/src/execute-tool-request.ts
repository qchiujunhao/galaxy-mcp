import type { components } from "./bindings";
import type { GalaxyContext } from "./context";
import { classifyHttp, GalaxyError, ToolRequestRejectedError, type ToolRequestRecovery } from "./errors";
import { isJobSuccess, isJobTerminal } from "./terminal-states";
import { waitForJob, type JobDetail } from "./wait";

export type ToolRequestDetail = components["schemas"]["ToolRequestDetailedModel"];

/** Nested inputs ONLY -- data refs as {src,id}/{src,location,ext}, batches as {__class__:'Batch',values}. */
export type ToolInputs = Record<string, unknown>;

export interface ExecuteToolRequestArgs {
  toolId: string;
  historyId: string;
  inputs: ToolInputs;
  toolVersion?: string;
}

export interface ImplicitCollectionRef {
  src: "hdca";
  id: string;
  output_name: string;
}

export interface ToolRun {
  toolRequestId: string;
  jobs: JobDetail[];
  implicitCollections: ImplicitCollectionRef[];
  state: "ok";
  // v1 omits per-dataset `outputs` (derivable from jobs[].outputs); deferred to v2 alongside richer output shaping.
}

export interface ToolSubmission {
  toolRequestId: string;
  toolId: string;
  historyId: string;
  state: "accepted";
}

export interface ToolRequestStatus {
  toolRequestId: string;
  requestState: string;
  state: "pending" | "ok" | "error" | "empty";
  stateMessage?: unknown;
  jobs: JobDetail[];
  implicitCollections: ImplicitCollectionRef[];
}

const TR = "/api/tool_requests/{id}" as const;
const TR_STATE = "/api/tool_requests/{id}/state" as const;

export async function submitToolRequest(
  args: ExecuteToolRequestArgs,
  ctx: GalaxyContext,
): Promise<ToolSubmission> {
  // Step 3: queue-and-return. 200 means QUEUED, not done.
  // Body is fully typed against JobRequest (no escape cast) so a future schema
  // drift in this -- the most important payload in the library -- fails the build.
  // send_email_notification is required by the generated type (Galaxy defaults it
  // server-side, but the binding marks it non-optional), so we send it explicitly.
  const submit = await ctx.client.POST("/api/jobs", {
    body: {
      tool_id: args.toolId,
      tool_version: args.toolVersion,
      history_id: args.historyId,
      inputs: args.inputs,
      strict: true,
      send_email_notification: false,
    },
  });
  if (submit.error || !submit.data) throw classifyHttp(submit.response.status, submit.error);
  const toolRequestId = submit.data.tool_request_id;
  if (typeof toolRequestId !== "string" || !toolRequestId.trim()) {
    throw new GalaxyError(
      `Galaxy returned no tool request id for tool ${args.toolId} in history ${args.historyId}; submission outcome unknown; do not resubmit automatically.`,
    );
  }
  return {
    toolRequestId,
    toolId: args.toolId,
    historyId: args.historyId,
    state: "accepted",
  };
}

export async function executeToolRequest(
  args: ExecuteToolRequestArgs,
  ctx: GalaxyContext,
): Promise<ToolRun> {
  const submission = await submitToolRequest(args, ctx);
  const { toolRequestId } = submission;
  const recovery: ToolRequestRecovery = { toolRequestId, toolId: args.toolId, historyId: args.historyId, jobIds: [] };
  try {
    // ToolRequestState has NO success state; success is derived from jobs.
    const state = await pollRequestState(toolRequestId, ctx);
    const detail = await fetchDetail(toolRequestId, ctx);
    if (state === "failed") {
      throw new ToolRequestRejectedError(args.toolId, extractErrMsg(detail.state_message), toolRequestId);
    }
    const jobRefs = detail.jobs ?? [];
    recovery.jobIds = jobRefs.map((ref) => ref.id);
    const implicitCollections = (detail.implicit_collections ?? []) as ImplicitCollectionRef[];
    const jobs: JobDetail[] = [];
    for (const ref of jobRefs) jobs.push(await waitForJob(ref.id, ctx));
    return { toolRequestId, jobs, implicitCollections, state: "ok" };
  } catch (error) {
    throw trackingError(error, recovery);
  }
}

/** Read one snapshot without waiting or submitting another tool request. */
export async function fetchToolRequestStatus(id: string, ctx: GalaxyContext): Promise<ToolRequestStatus> {
  const recovery: ToolRequestRecovery = { toolRequestId: id, jobIds: [] };
  try {
    const detail = await fetchDetail(id, ctx);
    const refs = detail.jobs ?? [];
    recovery.jobIds = refs.map((ref) => ref.id);
    if (typeof detail.request?.tool_id === "string") recovery.toolId = detail.request.tool_id;
    if (typeof detail.request?.history_id === "string") recovery.historyId = detail.request.history_id;
    const jobs: JobDetail[] = [];
    for (const ref of refs) {
      const { data, error, response } = await ctx.client.GET("/api/jobs/{job_id}", {
        params: { path: { job_id: ref.id } },
      });
      if (error || !data) throw classifyHttp(response.status, error);
      jobs.push(data as JobDetail);
    }
    const requestState = String(detail.state);
    const failed = requestState === "failed" || jobs.some((job) => isJobTerminal(job.state) && !isJobSuccess(job.state));
    const complete = requestState === "submitted" && jobs.length > 0 && jobs.every((job) => isJobSuccess(job.state));
    const empty = requestState === "submitted" && jobs.length === 0;
    return {
      toolRequestId: id,
      requestState,
      state: failed ? "error" : empty ? "empty" : complete ? "ok" : "pending",
      stateMessage: detail.state_message,
      jobs,
      implicitCollections: (detail.implicit_collections ?? []) as ImplicitCollectionRef[],
    };
  } catch (error) {
    throw trackingError(error, recovery);
  }
}

function trackingError(error: unknown, recovery: ToolRequestRecovery): GalaxyError {
  const result = error instanceof GalaxyError
    ? error
    : new GalaxyError(error instanceof Error ? error.message : String(error), { cause: error });
  result.recovery = recovery;
  return result;
}

async function pollRequestState(id: string, ctx: GalaxyContext): Promise<string> {
  const start = Date.now();
  for (let attempt = 0; ; attempt++) {
    if (ctx.signal?.aborted) throw new Error("aborted");
    const { data, error, response } = await ctx.client.GET(TR_STATE, {
      params: { path: { id } },
    });
    if (error || data == null) throw classifyHttp(response.status, error);
    const state = String(data); // bare string enum
    if (state !== "new") return state;
    if (Date.now() - start > ctx.poll.timeoutMs) {
      throw new Error(`Timed out waiting for tool request ${id} to leave 'new'`);
    }
    await sleep(ctx.poll.intervalMs, ctx.signal);
  }
}

async function fetchDetail(id: string, ctx: GalaxyContext): Promise<ToolRequestDetail> {
  const { data, error, response } = await ctx.client.GET(TR, { params: { path: { id } } });
  if (error || !data) throw classifyHttp(response.status, error);
  return data;
}

/** state_message is a plain string in Galaxy 26.0 and an {err_msg} object in 26.1+. */
function extractErrMsg(stateMessage: unknown): string {
  if (typeof stateMessage === "string" && stateMessage) return stateMessage;
  if (stateMessage && typeof stateMessage === "object" && "err_msg" in stateMessage) {
    return String((stateMessage as { err_msg: unknown }).err_msg);
  }
  return "tool request failed to expand";
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((res, rej) => {
    if (signal?.aborted) return rej(new Error("aborted"));
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      res();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      rej(new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
