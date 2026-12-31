import { z } from "zod";
import type { GalaxyContext } from "../context";
import { GalaxyNotFoundError, GalaxyValidationError, httpError } from "../errors";
import { legacyPut } from "../legacy";
import { pyStrip } from "../python-str";
import { isEncodedId, notAGalaxyId } from "./encoded-id";
import { notADataset } from "./get-dataset-details";
import { register, runOperation } from "./registry";
import type { AnyOperation, Operation } from "./types";

export interface UpdatedDataset {
  id: string;
  hid: number;
  name: string;
  history_id: string;
  state: string;
  deleted: boolean;
  purged: boolean;
}

const input = {
  datasetId: z
    .string()
    .describe("Dataset id. Not a collection's, which can also be the id of an unrelated dataset"),
  name: z.string().nullish().describe("New name"),
  deleted: z.boolean().nullish().describe("true deletes the dataset, false restores a deleted one"),
};
type In = { datasetId: string; name?: string | null; deleted?: boolean | null };

async function run(i: In, ctx: GalaxyContext): Promise<UpdatedDataset> {
  // server.py, update_dataset: each refused before anything is sent, a null being an unset field.
  if (i.name == null && i.deleted == null) {
    throw new GalaxyValidationError(
      "No fields provided to update. Pass at least one of: name, deleted.",
    );
  }
  if (i.name != null && pyStrip(i.name) === "") {
    throw new GalaxyValidationError("name is empty. Nothing was sent to Galaxy.");
  }
  if (!isEncodedId(i.datasetId)) {
    throw new GalaxyNotFoundError(notAGalaxyId("Dataset", i.datasetId, "get_history_contents()"));
  }

  // Older Galaxies update a dataset only through its history, which the read finds.
  const { data, error, response } = await ctx.client.GET("/api/datasets/{dataset_id}", {
    params: { path: { dataset_id: i.datasetId } },
  });
  if (error || !data) throw await notADataset(ctx, i.datasetId, httpError(response, error));
  const before = data as UpdatedDataset;
  // Galaxy would clear the deleted flag and leave a dataset with no data behind it.
  if (before.purged && i.deleted === false) {
    throw new GalaxyValidationError(
      `Dataset '${before.name}' was purged: its data is gone and cannot be restored. ` +
        "Nothing was changed.",
    );
  }
  const updated = await legacyPut<UpdatedDataset>(
    ctx,
    `/api/histories/${before.history_id}/contents/${i.datasetId}`,
    {
      body: {
        ...(i.name != null && { name: i.name }),
        ...(i.deleted != null && { deleted: i.deleted }),
      },
    },
  );
  const { id, hid, name, history_id, state, deleted, purged } = updated;
  return { id, hid, name, history_id, state, deleted, purged };
}

export const updateDatasetOp: Operation<typeof input, UpdatedDataset> = {
  name: "update_dataset",
  domain: "datasets",
  summary:
    "Rename, delete or restore a dataset. A deleted dataset can be restored until Galaxy purges " +
    "its data. Deleting every output dataset of a job that has not finished also cancels that job, " +
    "which leaves no data to restore.",
  input,
  readOnly: false,
  destructive: true,
  run,
  project: ({ name, state }, i) => {
    const done = i.name == null ? [] : ["renamed"];
    if (i.deleted != null) done.push(i.deleted ? "deleted" : "restored");
    // The state a cancelled job's outputs have: restoring one brings back an empty dataset.
    const empty = i.deleted === false && state === "discarded" ? ". Galaxy holds no data for it" : "";
    return { message: `Updated dataset '${name}' (${done.join(", ")})${empty}` };
  },
  // server.py, update_dataset: one handler around a bioblend read and a bioblend write.
  failure: {
    shape: (facts) => (facts.method === "GET" ? "bioblend-get" : "bioblend-write"),
    action: "Update dataset",
    context: (i) => ({ dataset_id: i.datasetId }),
  },
};

register(updateDatasetOp as AnyOperation);

export const updateDataset = (i: In, ctx: GalaxyContext) => runOperation(updateDatasetOp, i, ctx);
