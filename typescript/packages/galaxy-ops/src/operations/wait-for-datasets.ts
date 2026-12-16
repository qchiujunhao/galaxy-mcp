import { z } from "zod";
import type { GalaxyContext } from "../context";
import { GalaxyConnectionError, GalaxyValidationError, httpError } from "../errors";
import { isEncodedId } from "./encoded-id";
import { register, runOperation } from "./registry";
import type { AnyOperation, Operation } from "./types";

/**
 * Galaxy's Dataset.non_ready_states. A dataset in any other state stays in it until someone acts.
 * Shared with server.py's _DATASET_PROCESSING_STATES.
 */
const PROCESSING = ["new", "upload", "queued", "running", "setting_metadata"];
const MAX_DATASETS = 50;
const POLL_MS = 3000;

export interface WaitedDataset {
  id: string;
  hid: number | null;
  name: string | null;
  state: string;
}

export interface DatasetsWait {
  done: boolean;
  datasets: WaitedDataset[];
  missing: string[];
}

/** The id, hid, name and state of a history's datasets that match one more filter. */
async function read(ctx: GalaxyContext, historyId: string, field: string, value: string): Promise<WaitedDataset[]> {
  const { data, error, response } = await ctx.client.GET("/api/histories/{history_id}/contents", {
    params: {
      path: { history_id: historyId },
      query: {
        v: "dev",
        order: "hid-asc",
        limit: MAX_DATASETS,
        keys: "id,hid,name,state",
        q: ["deleted", "history_content_type", field],
        qv: ["False", "dataset", value],
      },
    },
  });
  if (error || !data) throw httpError(response, error);
  if (!Array.isArray(data)) {
    throw new GalaxyConnectionError("Galaxy did not answer with a list of datasets, so no state was read.");
  }
  return (data as unknown as WaitedDataset[]).map(({ id, hid, name, state }) => ({
    id,
    hid: hid ?? null,
    name: name ?? null,
    state: state ?? null,
  }));
}

/** server.py, _wait_message. */
function message({ datasets, missing, done }: DatasetsWait): string {
  const asked = datasets.length + missing.length;
  const processing = datasets.filter((d) => PROCESSING.includes(d.state)).length;
  const ready = datasets.filter((d) => d.state === "ok").length;
  let absent = missing.length ? ` Not in this history: ${missing.length}.` : "";
  if (processing) {
    return (
      `${processing} of ${asked} datasets are still processing.${absent} ` +
      "Call wait_for_datasets again to keep waiting."
    );
  }
  if (!done) {
    return (
      `${ready} of ${asked} datasets are ready, and others are still processing. ` +
      "Call wait_for_datasets again to wait for those."
    );
  }
  if (!asked) return "No dataset in this history is processing.";
  if (ready + missing.length < asked) {
    absent += " The rest will not change by themselves; get_job_details says why one failed.";
  }
  return `${ready} of ${asked} datasets are ready.${absent}`;
}

const input = {
  historyId: z.string().describe("Encoded id of the history that holds the datasets"),
  datasetIds: z
    .array(z.string())
    .nullish()
    .describe(
      "Encoded dataset ids to wait for, at most 50, not collection ids. Omit to wait for the " +
        "datasets now processing, the oldest 50 of them",
    ),
  timeoutSeconds: z
    .number()
    .int()
    .default(30)
    .describe("How long to wait in this call, 1 to 45 seconds (default 30)"),
};
type In = { historyId: string; datasetIds?: string[] | null; timeoutSeconds?: number };

const byId = (ids: string[]) => ids.map((id) => `dataset-${id}`).join(",");

async function run(i: In, ctx: GalaxyContext): Promise<DatasetsWait> {
  const timeoutSeconds = i.timeoutSeconds ?? 30;
  const datasetIds = i.datasetIds ?? null;
  if (timeoutSeconds < 1 || timeoutSeconds > 45) {
    throw new GalaxyValidationError(`timeout_seconds must be 1 to 45 (got ${timeoutSeconds})`);
  }
  if (datasetIds && (datasetIds.length < 1 || datasetIds.length > MAX_DATASETS)) {
    throw new GalaxyValidationError(`dataset_ids takes 1 to ${MAX_DATASETS} ids (got ${datasetIds.length})`);
  }
  for (const value of [i.historyId, ...(datasetIds ?? [])]) {
    if (!isEncodedId(value)) {
      throw new GalaxyValidationError(
        `'${value}' is not a Galaxy id: Galaxy's ids are hex strings, as get_histories ` +
          "and get_history_contents report them. Nothing was sent to Galaxy.",
      );
    }
  }
  const deadline = Date.now() + timeoutSeconds * 1000;
  // Galaxy decodes an id in either case and answers in lowercase.
  let wanted = datasetIds && [...new Set(datasetIds.map((id) => id.toLowerCase()))];
  for (;;) {
    const datasets: WaitedDataset[] = wanted
      ? await read(ctx, i.historyId, "type_id-in", byId(wanted))
      : await read(ctx, i.historyId, "state-in", PROCESSING.join(","));
    // From here on, these datasets: ones added meanwhile do not extend the wait.
    wanted ??= datasets.map((dataset) => dataset.id);
    const processing = datasets.some((dataset) => PROCESSING.includes(dataset.state));
    if (!processing || Date.now() + POLL_MS > deadline) {
      const found = new Set(datasets.map((dataset) => dataset.id));
      // A full first page may have left others out.
      const more = !datasetIds && wanted.length === MAX_DATASETS;
      return { done: !processing && !more, datasets, missing: wanted.filter((id) => !found.has(id)) };
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

export const waitForDatasetsOp: Operation<typeof input, DatasetsWait> = {
  name: "wait_for_datasets",
  domain: "datasets",
  summary:
    "Wait for uploads or job outputs in a history to finish, then report their states. Use it " +
    "after starting an upload or a run, instead of asking the user to watch. Call it again while " +
    "done is false.",
  input,
  run,
  project: (out) => ({ message: message(out) }),
  // server.py, _wait_read: a requests GET, and get_history_contents' sentence for a 404.
  failure: {
    shape: "raise-for-status",
    action: "Wait for datasets",
    context: (i) => ({ history_id: i.historyId }),
    sentence: (_text, status, i) =>
      status === 404
        ? `History ID '${i.historyId}' not found. Make sure to pass a valid history ID string.`
        : undefined,
  },
};

register(waitForDatasetsOp as AnyOperation);

export const waitForDatasets = (i: In, ctx: GalaxyContext) =>
  runOperation(waitForDatasetsOp, { ...i, timeoutSeconds: i.timeoutSeconds ?? 30 }, ctx);
