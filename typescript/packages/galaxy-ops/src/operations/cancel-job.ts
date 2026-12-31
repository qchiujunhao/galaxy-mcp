import { z } from "zod";
import type { GalaxyContext } from "../context";
import { GalaxyNotFoundError } from "../errors";
import { isEncodedId, notAGalaxyId } from "./encoded-id";
import { jobLookupFailure, jobNotFoundSentence } from "./jobs-common";
import { register, runOperation } from "./registry";
import type { AnyOperation, Operation } from "./types";

export interface CancelledJob {
  job_id: string;
  /** False when the job had already ended; nothing was changed then. */
  cancelled: boolean;
}

const input = {
  jobId: z.string().describe("Job id, as run_tool, list_jobs and get_job_details report it"),
};
type In = { jobId: string };

async function run(i: In, ctx: GalaxyContext): Promise<CancelledJob> {
  if (!isEncodedId(i.jobId)) {
    throw new GalaxyNotFoundError(notAGalaxyId("Job", i.jobId, "list_jobs()"));
  }
  const { data, error, response } = await ctx.client.DELETE("/api/jobs/{job_id}", {
    params: { path: { job_id: i.jobId } },
  });
  // Galaxy answers true or false, so a falsy body is an answer and not a failure.
  if (error || data === undefined) throw jobLookupFailure(response, error);
  return { job_id: i.jobId, cancelled: data };
}

export const cancelJobOp: Operation<typeof input, CancelledJob> = {
  name: "cancel_job",
  domain: "jobs",
  summary:
    "Cancel a job. Its outputs are deleted, also those of a skipped or stopped job, and Galaxy " +
    "shows the job's state as deleting, then deleted. If cancelled is false, the job had already " +
    "ended as ok, error or deleted, and nothing was changed.",
  input,
  readOnly: false,
  destructive: true,
  run,
  project: ({ job_id, cancelled }) => ({
    message: cancelled
      ? `Cancelled job '${job_id}'`
      : `Job '${job_id}' had already ended; nothing was changed`,
  }),
  // server.py, _job_lookup_failed with action "Cancel job".
  failure: {
    shape: "bioblend-write",
    action: "Cancel job",
    context: (i) => ({ job_id: i.jobId }),
    sentence: (_text, status, i) =>
      status === 400 || status === 404 ? jobNotFoundSentence(i.jobId) : undefined,
  },
};

register(cancelJobOp as AnyOperation);

export const cancelJob = (i: In, ctx: GalaxyContext) => runOperation(cancelJobOp, i, ctx);
