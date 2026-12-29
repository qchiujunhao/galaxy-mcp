/**
 * create_dataset -- a small text or image, sent in the call itself, saved as a dataset.
 *
 * For a caller that has the content but no file Galaxy or this server could read: a model, or a
 * page that can only call tools. The bytes go to the Fetch API as a file part of the form, so
 * Galaxy stores them once. Its `pasted` and `base64://` sources take the same content, but keep
 * another copy of it in Galaxy's database, with the job.
 */

import { z } from "zod";
import type { GalaxyContext } from "../context";
import { GalaxyValidationError } from "../errors";
import { legacyPost } from "../legacy";
import { register, runOperation } from "./registry";
import type { AnyOperation, InputOf, Operation } from "./types";

export const CREATE_DATASET_MAX_BYTES = 2_000_000;

export interface CreateDatasetResult {
  outputs?: Array<{ id?: string; [k: string]: unknown }>;
  jobs?: unknown[];
  [k: string]: unknown;
}

const input = {
  historyId: z.string().describe("Encoded id of the history to save into"),
  name: z.string().describe("Name for the dataset"),
  content: z.string().nullish().describe("The content as text, such as a tab-separated table. Saved with Unix line endings. Give this or contentBase64"),
  contentBase64: z
    .string()
    .nullish()
    .describe("The content as base64 on one line, for a PNG image and other binary files. For code to fill in: too long to write out"),
  fileType: z
    .string()
    .default("auto")
    .describe("Galaxy file type, e.g. 'tabular', 'csv', 'png' (default: 'auto'). Galaxy shows PNG figures, not SVG"),
};
type In = InputOf<typeof input>;

const refuse = (why: string) => new GalaxyValidationError(`Create dataset failed: ${why} Nothing was saved.`);

/** The bytes to save, from whichever of the two was given. */
function bytesOf(i: In): Uint8Array<ArrayBuffer> {
  if ((i.content == null) === (i.contentBase64 == null)) throw refuse("give either content or content_base64.");
  let bytes: Uint8Array<ArrayBuffer>;
  if (i.content != null) bytes = new TextEncoder().encode(i.content);
  else {
    const coded = i.contentBase64!;
    // No group to repeat in the pattern: one overflows the stack on a few megabytes.
    if (coded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(coded)) {
      throw refuse("content_base64 is not plain base64: one line, without a data: prefix.");
    }
    bytes = Uint8Array.from(atob(coded), (c) => c.charCodeAt(0));
  }
  if (bytes.length === 0) throw refuse("the content is empty.");
  if (bytes.length > CREATE_DATASET_MAX_BYTES) {
    throw refuse(`the content is ${bytes.length} bytes and the limit is ${CREATE_DATASET_MAX_BYTES}; use upload_file or upload_file_from_url.`);
  }
  return bytes;
}

async function run(i: In, ctx: GalaxyContext): Promise<CreateDatasetResult> {
  const bytes = bytesOf(i);
  const form = new FormData();
  form.set("history_id", i.historyId);
  form.set(
    "targets",
    JSON.stringify([
      {
        destination: { type: "hdas" },
        elements: [{ src: "files", name: i.name, ext: i.fileType ?? "auto", to_posix_lines: i.content != null }],
      },
    ]),
  );
  form.set("files_0|file_data", new Blob([bytes]), "content");
  return legacyPost<CreateDatasetResult>(ctx, "/api/tools/fetch", { body: form });
}

export const createDatasetOp: Operation<typeof input, CreateDatasetResult> = {
  name: "create_dataset",
  domain: "datasets",
  readOnly: false,
  summary:
    "Save a small table, text or image you already have (up to 2 MB) as a new dataset in a history. For a file on " +
    "disk or at a URL, use the upload tools. Answers before Galaxy has processed it: outputs[0].id is the dataset " +
    "to check, and to refer to in a page.",
  input,
  run,
  project: (out, i) => ({ message: `Saved '${i.name}' as dataset '${out.outputs?.[0]?.id ?? ""}'` }),
  failure: {
    shape: "bioblend-write",
    action: "Create dataset",
    context: (i) => ({ history_id: i.historyId, name: i.name }),
  },
};

register(createDatasetOp as AnyOperation);

export const createDataset = (i: z.input<z.ZodObject<typeof input>>, ctx: GalaxyContext) =>
  runOperation(createDatasetOp, i as In, ctx);
