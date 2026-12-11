// /api/tool_requests/{id} and /api/invocations/{id}/jobs_summary are read as text and parsed
// here, so that every way a read can fail ends in one of this op's own two sentences.
import { z } from "zod";
import type { GalaxyContext } from "../context";
import { GalaxyConnectionError, GalaxyError, GalaxyNotFoundError, GalaxyValidationError } from "../errors";
import { invocationOutcome } from "../invocation-outcome";
import { JOB_FAILED_STATES, JOB_SETTLED_STATES } from "../terminal-states";
import { isEncodedId, isThisRecord } from "./encoded-id";
import { register, runOperation } from "./registry";
import type { AnyOperation, Operation } from "./types";

export type RunState = "accepted" | "queued" | "running" | "completed" | "failed" | "cancelled" | "empty" | "unknown";

export interface RunJobCounts {
  completed: number;
  failed: number;
  running: number;
  queued: number;
  other: number;
  total: number;
}

export interface RunOutput {
  name: string;
  id: string;
  src: "hda" | "hdca";
}

export interface RunStatus {
  kind: "tool" | "workflow";
  /** The run_id asked about, or null when the run was named by its jobs. */
  id: string | null;
  name: string;
  state: RunState;
  history_id: string | null;
  jobs: RunJobCounts | null;
  job_ids: string[] | null;
  outputs: RunOutput[] | null;
  reason: string | null;
}

/** What a run's state means, word for word as server.py's _RUN_STATE_SENTENCES. */
export const RUN_STATE_SENTENCES: Record<RunState, string> = {
  accepted: "Galaxy accepted the run and is preparing its jobs.",
  queued: "Waiting for jobs to start or for remaining steps to be scheduled.",
  running: "The run is in progress. Check it again later for its latest state.",
  completed: "Every job completed successfully. Read the outputs to review the results.",
  failed:
    "Galaxy reported a failed job or step. Other jobs may still be running; inspect the " +
    "failed jobs with get_job_details and get_job_logs before considering a new run.",
  cancelled: "The run was cancelled, or its jobs were stopped.",
  empty: "No jobs ran. This is not evidence of a successful analysis.",
  unknown:
    "Galaxy reports job states that do not add up to one answer; check the jobs with " +
    "get_job_details before relying on this run.",
};

const MAX_OUTPUTS = 50;
const MAX_JOB_IDS = 20;
const MAX_JOBS_ASKED = 100;
const INVOCATION_STATES = new Set([
  "new",
  "requires_materialization",
  "ready",
  "scheduled",
  "cancelled",
  "cancelling",
  "failed",
  "completed",
]);
export const LOOKS_LIKE_HID = /^#?\d{1,6}$/;

/** Galaxy holds nothing of the kind asked for under this id: a 404, or a 400 it could not decode. */
export class NoSuchRun extends Error {}

/** A read that did not answer with a record, for a reason the caller can be told. */
export class RunUnread extends Error {}

type Json = Record<string, unknown>;
type Get = (
  path: string,
  init: unknown,
) => Promise<{ data?: unknown; error?: unknown; response?: { status: number } }>;

/** GET one answer for get_run_status or wait_for_datasets. A failure throws NoSuchRun or RunUnread, and nothing else. */
export async function readRecord(ctx: GalaxyContext, path: string, query?: Record<string, string | string[]>): Promise<unknown> {
  const get = ctx.client.GET as unknown as Get;
  let reply: Awaited<ReturnType<Get>>;
  try {
    reply = await get(path, { params: { query }, parseAs: "text" });
  } catch (err) {
    // The client throws its own error for a refused redirect, with the status it answered.
    const status = err instanceof GalaxyError ? err.http?.status : undefined;
    if (typeof status === "number") throw new RunUnread(`Galaxy answered HTTP ${status}`);
    throw new RunUnread("the request to Galaxy did not complete");
  }
  const status = reply.response?.status ?? 0;
  if (status === 400 || status === 404) throw new NoSuchRun();
  if (status < 200 || status >= 300) throw new RunUnread(`Galaxy answered HTTP ${status}`);
  if (typeof reply.data !== "string") return reply.data;
  try {
    return JSON.parse(reply.data);
  } catch {
    throw new RunUnread("Galaxy's answer was not JSON");
  }
}

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;
const record = (value: unknown): Json =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** Output name to {id, src} maps, as a job and an invocation give them: each once, the first 50. */
function runOutputs(...groups: [unknown, "hda" | "hdca"][]): RunOutput[] | null {
  const listed: RunOutput[] = [];
  const seen = new Set<string>();
  for (const [value, src] of groups) {
    for (const [name, ref] of Object.entries(record(value))) {
      const id = text(record(ref).id);
      if (id && !seen.has(`${src}:${id}`)) {
        seen.add(`${src}:${id}`);
        listed.push({ name, id, src });
      }
    }
  }
  return listed.length ? listed.slice(0, MAX_OUTPUTS) : null;
}

function countJobs(states: Json): RunJobCounts {
  const counts: RunJobCounts = { completed: 0, failed: 0, running: 0, queued: 0, other: 0, total: 0 };
  for (const [state, count] of Object.entries(states)) {
    if (typeof count !== "number" || !Number.isInteger(count) || count < 0) {
      throw new RunUnread("Galaxy's job counts were not counts");
    }
    counts.total += count;
    if (state === "ok") counts.completed += count;
    else if ((JOB_FAILED_STATES as readonly string[]).includes(state)) counts.failed += count;
    else if (state === "running" || state === "finishing") counts.running += count;
    else if (["new", "resubmitted", "upload", "waiting", "queued"].includes(state)) counts.queued += count;
    else counts.other += count;
  }
  return counts;
}

/**
 * One word for a set of jobs. `populated` is whether every job the run will have exists.
 *
 * Settled and failed mean what they mean to get_invocations (JOB_SETTLED_STATES and
 * JOB_FAILED_STATES): any other state, paused aside, is still moving.
 */
function jobsState(states: Json, counts: RunJobCounts, populated: boolean): RunState {
  const n = (state: string) => (typeof states[state] === "number" ? (states[state] as number) : 0);
  if (counts.failed) return "failed";
  const active = Object.keys(states)
    .filter((state) => state !== "paused" && !(JOB_SETTLED_STATES as readonly string[]).includes(state))
    .reduce((sum, state) => sum + n(state), 0);
  if (active) return active === counts.queued ? "queued" : "running";
  if (n("stopped")) return "cancelled";
  if (n("paused")) return "unknown";
  if (!populated) return counts.total ? "queued" : "accepted";
  return counts.completed ? "completed" : "empty";
}

/**
 * Why a failed job failed, from its exit code: the job's record (without full) has no messages,
 * and its logs are get_job_logs'.
 */
function jobFailure(job: Json): string | null {
  const exitCode = job.exit_code;
  if (typeof exitCode === "number" && Number.isInteger(exitCode) && exitCode !== 0) {
    return `A job exited with code ${exitCode}.`;
  }
  return null;
}

function newRun(kind: "tool" | "workflow", runId: string | null): RunStatus {
  return {
    kind,
    id: runId,
    name: kind === "tool" ? "Tool run" : "Workflow run",
    state: "unknown",
    history_id: null,
    jobs: null,
    job_ids: null,
    outputs: null,
    reason: null,
  };
}

/**
 * Fill a tool run in from its jobs. A job Galaxy has no record of is the caller's mistake when
 * the caller named it (`missingJob` says what to tell them), and otherwise a read that did not
 * answer.
 */
async function readJobs(
  ctx: GalaxyContext,
  run: RunStatus,
  jobIds: string[],
  populated: boolean,
  implicitCollections: unknown[] = [],
  missingJob?: (jobId: string) => string,
): Promise<void> {
  const jobs: Json[] = [];
  for (const jobId of jobIds) {
    let job: unknown;
    try {
      job = await readRecord(ctx, `/api/jobs/${jobId}`);
    } catch (err) {
      if (!(err instanceof NoSuchRun)) throw err;
      if (missingJob) throw new GalaxyNotFoundError(missingJob(jobId));
      throw new RunUnread(`Galaxy has no record of job '${jobId}'`);
    }
    if (!isThisRecord(job, jobId)) throw new RunUnread(`Galaxy's answer for job '${jobId}' was not that job's record`);
    jobs.push(job as Json);
  }
  const states: Record<string, number> = {};
  let reason: string | null = null;
  for (const job of jobs) {
    const state = text(job.state) ?? "unknown";
    states[state] = (states[state] ?? 0) + 1;
    if ((state === "error" || state === "failed") && reason === null) reason = jobFailure(job);
  }
  run.jobs = countJobs(states);
  run.state = jobsState(states, run.jobs, populated);
  run.job_ids = jobIds.length ? jobIds.slice(0, MAX_JOB_IDS) : null;
  // A mapped run's collections first: what Galaxy gathers each job's output into.
  const implicit: Json = {};
  for (const ref of implicitCollections) {
    const name = text(record(ref).output_name);
    if (name) implicit[name] = ref;
  }
  const groups: [unknown, "hda" | "hdca"][] = [[implicit, "hdca"]];
  for (const job of jobs) groups.push([job.outputs, "hda"], [job.output_collections, "hdca"]);
  run.outputs = runOutputs(...groups);
  if (run.state === "failed" && reason) run.reason = reason;
  const first = jobs[0] ?? {};
  run.history_id = text(first.history_id);
  const toolId = text(first.tool_id);
  if (toolId) {
    // Only the label: a tool that will not give its name leaves the state as read.
    try {
      run.name = text(record(await readRecord(ctx, `/api/tools/${encodeURIComponent(toolId)}`)).name) ?? run.name;
    } catch (err) {
      if (!(err instanceof NoSuchRun || err instanceof RunUnread)) throw err;
    }
  }
}

async function readToolRequest(ctx: GalaxyContext, run: RunStatus, requestId: string): Promise<void> {
  const request = await readRecord(ctx, `/api/tool_requests/${requestId}`);
  const body = record(request);
  if (request !== body || (body.jobs !== undefined && !Array.isArray(body.jobs))) {
    throw new RunUnread("Galaxy's answer was not a tool request");
  }
  const jobIds = list(body.jobs).flatMap((ref) => text(record(ref).id) ?? []);
  const requestState = body.state;
  await readJobs(ctx, run, jobIds, requestState === "submitted", list(body.implicit_collections));
  if (requestState === "failed") {
    run.state = "failed";
    run.reason = text(body.state_message) ?? text(record(body.state_message).err_msg) ?? run.reason;
  } else if (requestState !== "new" && requestState !== "submitted") {
    run.state = "unknown";
  }
  if (run.reason) run.reason = run.reason.slice(0, 800);
  if (!run.history_id) run.history_id = text(record(body.request).history_id);
}

async function readInvocation(ctx: GalaxyContext, run: RunStatus, invocationId: string): Promise<void> {
  const answer = await readRecord(ctx, `/api/invocations/${invocationId}`);
  const invocation = record(answer);
  const state = invocation.state as string;
  if (!isThisRecord(answer, invocationId) || !INVOCATION_STATES.has(state)) {
    throw new RunUnread("Galaxy's answer was not this invocation's record");
  }
  run.history_id = text(invocation.history_id);
  run.outputs = runOutputs([invocation.outputs, "hda"], [invocation.output_collections, "hdca"]);
  const workflowId = text(invocation.workflow_id);
  if (workflowId) {
    // An invocation's workflow_id names the Workflow version, not the StoredWorkflow.
    try {
      const workflow = record(await readRecord(ctx, `/api/workflows/${workflowId}`, { instance: "true" }));
      run.name = text(workflow.name) ?? run.name;
    } catch (err) {
      if (!(err instanceof NoSuchRun || err instanceof RunUnread)) throw err;
    }
  }
  if (state === "cancelled" || state === "failed") {
    run.state = state;
    const reasons: string[] = [];
    for (const raw of list(invocation.messages).slice(0, 3)) {
      const message = record(raw);
      const reason = text(message.reason);
      const parts = [reason ? reason.replaceAll("_", " ") : null, text(message.details)].filter(
        (part): part is string => part !== null,
      );
      if (parts.length) reasons.push(parts.join(": "));
    }
    run.reason = reasons.join("; ").slice(0, 800) || null;
    return;
  }
  const summary = record(await readRecord(ctx, `/api/invocations/${invocationId}/jobs_summary`));
  const states = summary.states;
  if (!states || typeof states !== "object" || Array.isArray(states)) {
    throw new RunUnread("Galaxy did not give the invocation's job states");
  }
  run.jobs = countJobs(states as Json);
  // 'scheduled' and a populated_state of 'ok' say every step was expanded into jobs, not that
  // those jobs succeeded.
  const populated = (state === "scheduled" || state === "completed") && summary.populated_state === "ok";
  // The outcome get_invocations gives the same invocation, then what is still under way.
  const outcome = invocationOutcome(state, states as Record<string, number>);
  if (summary.populated_state === "failed" || outcome === "failed" || outcome === "failing") run.state = "failed";
  else if (outcome === "completed") run.state = populated ? "completed" : "queued";
  else run.state = jobsState(states as Json, run.jobs, populated);
  if (state === "cancelling") {
    run.state = "running";
    run.reason = "Cancellation was requested; Galaxy has not yet confirmed that the run stopped.";
  }
}

/** Refuse, before anything is sent, a value that cannot name a run or a job. */
function checkRunHandle(value: string): void {
  if (LOOKS_LIKE_HID.test(value.trim())) {
    throw new GalaxyValidationError(
      `'${value}' looks like a history item number (hid), not a run. Pass the invocation ` +
        "id invoke_workflow answered with, or the ids of the jobs run_tool answered with as " +
        "job_ids. Nothing was sent to Galaxy.",
    );
  }
  if (!isEncodedId(value)) {
    throw new GalaxyValidationError(
      `'${value}' is not a Galaxy id: Galaxy's ids are hex strings, as invoke_workflow and ` +
        "run_tool report them. Nothing was sent to Galaxy.",
    );
  }
}

const input = {
  runId: z.string().nullish().describe('A workflow invocation id, or a tool request id with kind="tool"'),
  jobIds: z.array(z.string()).nullish().describe("The ids of the jobs run_tool answered with, at most 100"),
  kind: z
    .enum(["tool", "workflow"])
    .nullish()
    .describe('"tool" when runId is a tool request id; otherwise "workflow" (the default)'),
};
type In = { runId?: string | null; jobIds?: string[] | null; kind?: "tool" | "workflow" | null };

async function run(i: In, ctx: GalaxyContext): Promise<RunStatus> {
  // server.py, get_run_status: every refusal here is worded there and sent before anything is
  // asked of Galaxy, so none of them carries a status.
  const jobIds = i.jobIds ?? null;
  if (i.runId != null && jobIds !== null) {
    throw new GalaxyValidationError("get_run_status takes a run_id or job_ids, not both. Nothing was sent to Galaxy.");
  }
  if (!i.runId && !jobIds?.length) {
    throw new GalaxyValidationError(
      "get_run_status needs a run_id (the invocation id invoke_workflow answered with) or " +
        "job_ids (the ids of the jobs run_tool answered with); neither was given.",
    );
  }
  if (jobIds !== null) {
    if (i.kind === "workflow") {
      throw new GalaxyValidationError(
        "job_ids are a tool run's jobs; a workflow is checked by run_id, the invocation " +
          "id invoke_workflow answered with. Nothing was sent to Galaxy.",
      );
    }
    if (jobIds.length > MAX_JOBS_ASKED) {
      throw new GalaxyValidationError(
        `get_run_status reads at most ${MAX_JOBS_ASKED} jobs at once; ` +
          `${jobIds.length} were given. Nothing was sent to Galaxy.`,
      );
    }
  }
  const runId = i.runId ?? null;
  for (const handle of jobIds ?? [runId as string]) checkRunHandle(handle);

  const status = newRun(jobIds !== null || i.kind === "tool" ? "tool" : "workflow", runId);
  try {
    if (jobIds !== null) {
      await readJobs(ctx, status, jobIds, true, [], (jobId) =>
        `Galaxy has no job with id '${jobId}'. Pass the ids of the jobs run_tool ` +
        "answered with (its data.jobs).",
      );
    } else if (i.kind === "tool") {
      await readToolRequest(ctx, status, runId as string);
    } else {
      await readInvocation(ctx, status, runId as string);
    }
  } catch (err) {
    if (err instanceof NoSuchRun) {
      if (i.kind === "tool") {
        throw new GalaxyNotFoundError(
          `Galaxy has no tool request with id '${runId}'. For a tool run, pass the ids ` +
            "of the jobs run_tool answered with as job_ids.",
        );
      }
      throw new GalaxyNotFoundError(
        `Galaxy has no workflow invocation with id '${runId}'. Pass the invocation id ` +
          "invoke_workflow answered with, or a tool run's job ids as job_ids -- not a history " +
          "or dataset id.",
      );
    }
    if (err instanceof RunUnread) {
      throw new GalaxyConnectionError(
        `Could not confirm the state of this run: ${err.message}. The run itself is not ` +
          "affected; check it again with get_run_status, and do not submit it again.",
      );
    }
    throw err;
  }
  return status;
}

export const getRunStatusOp: Operation<typeof input, RunStatus> = {
  name: "get_run_status",
  domain: "jobs",
  summary:
    "Check how a run you started is going: one read of its state, never a new submission. " +
    "Pass the run as run_tool or invoke_workflow answered with it: jobIds for a tool run (the " +
    "ids in run_tool's data.jobs), or runId for a workflow invocation (its id from " +
    "invoke_workflow). Give one of runId and jobIds. A runId is read as a workflow " +
    'invocation; pass kind="tool" to read it as a tool request id instead. The answer adds ' +
    "the run's jobs up to one state: " +
    "accepted, queued, running, completed, failed, cancelled, empty (no jobs ran, which is not " +
    "a success) or unknown. It counts the jobs by state and lists the datasets (hda) and " +
    "collections (hdca) the run writes, by output name: what to wait for with " +
    "wait_for_datasets and read next. A failed run carries Galaxy's reason when its records " +
    "give one; get_job_logs has the logs.",
  input,
  run,
  project: (out) => ({ message: RUN_STATE_SENTENCES[out.state] }),
};

register(getRunStatusOp as AnyOperation);

export const getRunStatus = (i: In, ctx: GalaxyContext) => runOperation(getRunStatusOp, i, ctx);
