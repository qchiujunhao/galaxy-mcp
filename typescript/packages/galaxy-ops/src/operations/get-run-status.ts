import { z } from "zod";
import type { GalaxyContext } from "../context";
import { GalaxyConnectionError, GalaxyNotFoundError, GalaxyValidationError, httpError } from "../errors";
import { invocationOutcome, type JobStates } from "../invocation-outcome";
import { pyFormatError } from "../python-failure";
import { JOB_FAILED_STATES, JOB_SETTLED_STATES } from "../terminal-states";
import { satisfiesRequirement } from "../version";
import { stepsInOrder } from "../workflow-steps";
import { isEncodedId, isThisRecord, notAGalaxyId, notThatRecord } from "./encoded-id";
import { register, runOperation } from "./registry";
import type { AnyOperation, Operation } from "./types";

/** What each state of a run means, word for word as server.py's _RUN_MESSAGES. */
const RUN_MESSAGES = {
  queued: "Waiting for jobs to start or for the remaining steps to be scheduled.",
  running: "The run is in progress. Check it again later.",
  failing:
    "Part of the run failed and the rest has not finished. If only paused jobs are left, " +
    "someone has to resume them.",
  paused: "Jobs are paused, usually because an input failed. Someone has to resume them.",
  completed: "The run finished and no job failed. Read the outputs to review the results.",
  failed:
    "A job or a step failed. list_jobs with this history_id and state error finds the failed " +
    "jobs, and get_job_logs has their logs.",
  cancelling: "Cancellation was requested; Galaxy has not confirmed that the run stopped.",
  cancelled: "The run was cancelled, or its jobs were deleted.",
  empty: "The run ended and no job completed, so there is no result.",
  unknown:
    "Galaxy before 26.0 does not count the jobs of sub-workflows. Check each sub-workflow's " +
    "invocation with get_invocations.",
};
const MAX_JOBS = 50;
const MAX_OUTPUTS = 50;
const QUEUED_STATES = ["new", "resubmitted", "upload", "waiting", "queued"];
/** A caller that takes a failed read for a failed run would run the analysis twice. */
const UNCONFIRMED = "The run's state is unconfirmed; check it again, and do not submit it again.";

export type RunState = keyof typeof RUN_MESSAGES;

export interface RunOutput {
  name: string;
  id: string;
  src: string;
}

export interface RunStatus {
  state: RunState;
  history_id: string | null;
  /** How many of the run's jobs are in each Galaxy state. */
  job_states: JobStates;
  outputs: RunOutput[];
  reason: string | null;
}

type OutputRefs = Record<string, { id: string; src: string }> | null;
interface Outputs {
  outputs?: OutputRefs;
  output_collections?: OutputRefs;
}
interface Job extends Outputs {
  id: string;
  state: string;
  history_id?: string | null;
  exit_code?: number | null;
}
interface Invocation extends Outputs {
  state?: string;
  history_id?: string | null;
  steps?: { subworkflow_invocation_id?: string | null }[];
  messages?: { reason?: string; details?: string | null }[];
}
interface JobsSummary {
  states?: JobStates;
  populated_state?: string;
}

/** One record a run's state is taken from, refused unless it is the one asked for. */
async function read<T>(
  noun: "job" | "invocation",
  id: string,
  get: () => Promise<{ data?: unknown; error?: unknown; response: Response }>,
): Promise<T> {
  const { data, error, response } = await get();
  if (response?.status === 400 || response?.status === 404) {
    const Noun = noun === "job" ? "Job" : "Invocation";
    throw new GalaxyNotFoundError(
      `${Noun} ID '${id}' not found or not accessible. ` +
        `Make sure the ${noun} exists and you have permission to view it.`,
    );
  }
  if (error || !data) throw httpError(response, error);
  if (!isThisRecord(data, id)) throw new GalaxyConnectionError(`${notThatRecord(noun, id)} ${UNCONFIRMED}`);
  return data as T;
}

/** One word for a run's jobs. A failure is the one get_invocations reports. */
function runState(scheduling: string | undefined, jobStates: JobStates, allCreated: boolean): RunState {
  const outcome = invocationOutcome(scheduling, jobStates);
  if (outcome === "failing" || outcome === "failed") return outcome;
  const present = Object.keys(jobStates).filter((state) => jobStates[state]);
  const settled: readonly string[] = [...JOB_SETTLED_STATES, "paused"];
  const moving = present.filter((state) => !settled.includes(state));
  if (moving.length) return moving.every((state) => QUEUED_STATES.includes(state)) ? "queued" : "running";
  if (present.includes("deleted") && allCreated) return "cancelled";
  if (present.includes("paused")) return "paused";
  if (!allCreated) return "queued";
  return present.includes("ok") ? "completed" : "empty";
}

/** The outputs jobs or an invocation name, each once: mapped jobs share a collection. */
function runOutputs(records: Outputs[]): RunOutput[] {
  const outputs = new Map<string, RunOutput>();
  for (const record of records) {
    for (const refs of [record.outputs, record.output_collections]) {
      // In the one order both servers keep, so that both cut the list alike.
      for (const [name, ref] of stepsInOrder(refs ?? {})) {
        const { id, src } = ref as { id: string; src: string };
        const key = `${src}:${id}`;
        if (!outputs.has(key)) outputs.set(key, { name, id, src });
      }
    }
  }
  return [...outputs.values()].slice(0, MAX_OUTPUTS);
}

async function readToolRun(ctx: GalaxyContext, jobIds: string[]): Promise<RunStatus> {
  const jobs: Job[] = [];
  // Galaxy decodes an id in either case, so one named twice is one job.
  for (const jobId of new Set(jobIds.map((id) => id.toLowerCase()))) {
    const params = { path: { job_id: jobId } };
    jobs.push(await read<Job>("job", jobId, () => ctx.client.GET("/api/jobs/{job_id}", { params })));
  }
  const jobStates: JobStates = {};
  for (const { state } of jobs) jobStates[state] = (jobStates[state] ?? 0) + 1;
  const failed = jobs.find((job) => (JOB_FAILED_STATES as readonly string[]).includes(job.state));
  return {
    state: runState("scheduled", jobStates, true),
    history_id: jobs[0]?.history_id ?? null,
    job_states: jobStates,
    outputs: runOutputs(jobs),
    reason: failed
      ? `Job ${failed.id} failed${failed.exit_code ? ` with exit code ${failed.exit_code}` : ""}.`
      : null,
  };
}

async function readWorkflowRun(ctx: GalaxyContext, invocationId: string): Promise<RunStatus> {
  const params = { path: { invocation_id: invocationId } };
  const readInvocation = () =>
    read<Invocation>("invocation", invocationId, () => ctx.client.GET("/api/invocations/{invocation_id}", { params }));
  let invocation = await readInvocation();
  const summary = await read<JobsSummary>("invocation", invocationId, () =>
    ctx.client.GET("/api/invocations/{invocation_id}/jobs_summary", { params }),
  );
  const jobStates = summary.states ?? {};
  const populated = summary.populated_state;
  // Said of a cancelled invocation too, which this one may have become since it was read.
  if (populated === "failed") invocation = await readInvocation();

  const scheduling = invocation.state;
  let state: RunState;
  if (scheduling === "cancelling" || scheduling === "cancelled") {
    state = scheduling;
  } else {
    const allCreated =
      populated === "failed" || (populated === "ok" && (scheduling === "scheduled" || scheduling === "completed"));
    state = runState(populated === "failed" ? "failed" : scheduling, jobStates, allCreated);
    // Until 26.0 the summary leaves the jobs of sub-workflows out, so it cannot end the run.
    if (
      !["queued", "running", "failing", "failed"].includes(state) &&
      invocation.steps?.some((step) => step.subworkflow_invocation_id)
    ) {
      const version = (await ctx.galaxyVersion?.())?.version;
      if (!version || !satisfiesRequirement(version, ">=26.0")) state = "unknown";
    }
  }
  // The one warning Galaxy files among the reasons a run stopped is left out.
  const why = invocation.messages?.find((message) => message.reason !== "workflow_output_not_found");
  return {
    state,
    history_id: invocation.history_id ?? null,
    job_states: jobStates,
    outputs: runOutputs([invocation]),
    reason: why ? [why.reason, why.details].filter(Boolean).join(": ") : null,
  };
}

const input = {
  invocationId: z.string().nullish().describe("The id of the invocation invoke_workflow answered with"),
  jobIds: z.array(z.string()).nullish().describe("The ids of the jobs run_tool answered with, at most 50"),
};
type In = { invocationId?: string | null; jobIds?: string[] | null };

async function run(i: In, ctx: GalaxyContext): Promise<RunStatus> {
  const invocationId = i.invocationId ?? null;
  const jobIds = i.jobIds ?? null;
  if ((invocationId === null) === (jobIds === null)) {
    throw new GalaxyValidationError(
      "get_run_status takes one of invocation_id (from invoke_workflow) and job_ids (from run_tool)",
    );
  }
  if (jobIds && (jobIds.length < 1 || jobIds.length > MAX_JOBS)) {
    throw new GalaxyValidationError(`job_ids takes 1 to ${MAX_JOBS} ids (got ${jobIds.length})`);
  }
  for (const jobId of jobIds ?? []) {
    if (!isEncodedId(jobId)) throw new GalaxyNotFoundError(notAGalaxyId("Job", jobId, "run_tool"));
  }
  if (invocationId !== null && !isEncodedId(invocationId)) {
    throw new GalaxyNotFoundError(notAGalaxyId("Invocation", invocationId, "invoke_workflow"));
  }
  return jobIds ? readToolRun(ctx, jobIds) : readWorkflowRun(ctx, invocationId as string);
}

export const getRunStatusOp: Operation<typeof input, RunStatus> = {
  name: "get_run_status",
  domain: "jobs",
  summary:
    "Check how a run you started is going: one read of its state, never a new submission. Pass " +
    "jobIds for a tool run or invocationId for a workflow run, one of the two. The answer has one " +
    "state for the run (queued, running, failing, paused, completed, failed, cancelling, " +
    "cancelled, empty or unknown), how many jobs are in each Galaxy state, the first 50 outputs, " +
    "and why it failed or was cancelled when Galaxy says.",
  input,
  run,
  project: (out) => ({ message: RUN_MESSAGES[out.state] }),
  // server.py, _run_read.
  failure: {
    shape: "bioblend-get",
    sentence: (text, status) => `${pyFormatError("Get run status", text, status)}. ${UNCONFIRMED}`,
  },
};

register(getRunStatusOp as AnyOperation);

export const getRunStatus = (i: In, ctx: GalaxyContext) => runOperation(getRunStatusOp, i, ctx);
