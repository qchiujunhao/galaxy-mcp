/**
 * upload_file_from_url -- classic upload1 tool form via /api/tools.
 *
 * Mirrors BioBlend's put_url / paste_content which POSTs to the classic Galaxy
 * upload controller. Returns the run result immediately with no wait.
 *
 * That form takes text in the same field, and saves what does not start like a URL. A data: URL
 * would be saved as its own text, so its bytes go in the form's file field.
 */

import { z } from "zod";
import type { GalaxyContext } from "../context";
import { GalaxyValidationError } from "../errors";
import { legacyPost } from "../legacy";
import { register, runOperation } from "./registry";
import type { AnyOperation, InputOf, Operation } from "./types";

export interface UploadFileFromUrlResult {
  outputs?: unknown[];
  jobs?: unknown[];
  [k: string]: unknown;
}

const input = {
  url: z
    .string()
    .describe(
      "URL of the file to upload. For small content you already have, give the content instead: a table as text, " +
        "or an image as a base64 data: URL (data:image/png;base64,...). Text that starts with a URL is fetched; to save it as text, give a data: URL",
    ),
  historyId: z.string().optional().describe("Target history id; omit to use Galaxy's default"),
  fileType: z.string().default("auto").describe("Galaxy file type, e.g. 'fasta', 'fastq', 'bam' (default: 'auto')"),
  dbkey: z.string().default("?").describe("Genome build / database key (default: '?')"),
  fileName: z.string().optional().describe("Name for the uploaded dataset in Galaxy (inferred from URL if omitted; give one for content)"),
};

type In = { url: string; historyId?: string; fileType?: string; dbkey?: string; fileName?: string };

/** The bytes of a data: URL, or undefined when `url` is not one. */
function dataUrlBytes(url: string): Uint8Array<ArrayBuffer> | undefined {
  const prefix = /^\s*data:([\w.+-]+\/[\w.+-]+)?(;[^,\n]*)?,/i.exec(url)?.[0];
  if (prefix === undefined) return undefined;
  const coded = /; *base64,$/i.test(prefix) ? url.slice(prefix.length) : "";
  // No group to repeat in the pattern: one overflows the stack on a few megabytes.
  if (!coded || coded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(coded)) {
    throw new GalaxyValidationError("Upload file from URL failed: the data: URL is not valid base64. Nothing was uploaded.");
  }
  return Uint8Array.from(atob(coded), (c) => c.charCodeAt(0));
}

async function run(i: In, ctx: GalaxyContext): Promise<UploadFileFromUrlResult> {
  const toolInputs: Record<string, unknown> = {
    file_type: i.fileType ?? "auto",
    dbkey: i.dbkey ?? "?",
    "files_0|type": "upload_dataset",
  };
  if (i.fileName) {
    toolInputs["files_0|NAME"] = i.fileName;
  }

  const bytes = dataUrlBytes(i.url);
  if (bytes) {
    const form = new FormData();
    form.set("tool_id", "upload1");
    form.set("inputs", JSON.stringify(toolInputs));
    if (i.historyId) form.set("history_id", i.historyId);
    form.set("files_0|file_data", new Blob([bytes]), i.fileName || "Pasted Entry");
    return legacyPost<UploadFileFromUrlResult>(ctx, "/api/tools", { body: form });
  }

  const body: Record<string, unknown> = {
    tool_id: "upload1",
    inputs: toolInputs,
    "files_0|url_paste": i.url,
  };
  if (i.historyId) {
    body["history_id"] = i.historyId;
  }

  return legacyPost<UploadFileFromUrlResult>(ctx, "/api/tools", { body });
}

export const uploadFileFromUrlOp: Operation<typeof input, UploadFileFromUrlResult> = {
  name: "upload_file_from_url",
  domain: "datasets",
  readOnly: false,
  summary:
    "Upload a file from a URL, or small content given in its place, to a Galaxy history via the classic upload1 tool form. Returns immediately with job info (no wait).",
  input,
  run,
  project: (_out, i) => ({
    message: `Submitted URL upload to history ${i.historyId ?? "(default)"}`,
  }),
};

register(uploadFileFromUrlOp as AnyOperation);

export const uploadFileFromUrl = (i: In, ctx: GalaxyContext) => runOperation(uploadFileFromUrlOp, i as InputOf<typeof input>, ctx);
