/**
 * start_file_upload -- open a resumable upload on Galaxy for bytes someone else will send.
 *
 * For a file on the caller's side of a remote server: the assistant's own code environment
 * sends the bytes straight to the address this returns, with tus PATCH requests, and
 * finish_file_upload then makes a dataset of them. The bytes never pass through this library,
 * and the API key never leaves it: Galaxy checks the key when the upload is created, and after
 * that the upload's own address is what lets the bytes in.
 */

import { z } from "zod";
import type { GalaxyContext } from "../context";
import { GalaxyConnectionError, GalaxyValidationError } from "../errors";
import { UPLOAD_CHUNK_BYTES, uploadPathIn } from "../upload-route";
import { register, runOperation } from "./registry";
import type { AnyOperation, InputOf, Operation } from "./types";
import {
  checkUploadName,
  galaxyReason,
  LARGEST_SIZE,
  rawRequest,
  statusError,
  TUS_VERSION,
  uploadRoute,
} from "./upload-common";

export interface StartFileUploadResult {
  upload_url: string;
  session_id: string;
  chunk_bytes: number;
  file_name: string;
  size: number;
}

const input = {
  fileName: z
    .string()
    .describe("The file's name without a folder, such as reads.fastq.gz; Galaxy names the dataset after it"),
  size: z
    .number()
    .int()
    .describe("The file's size in bytes. Galaxy accepts exactly this many and refuses a size larger than it allows."),
};
type In = { fileName: string; size: number };

/** Base64 of the name's UTF-8 bytes, the way tus metadata carries a value. */
function metadataValue(value: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(value)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function run(i: In, ctx: GalaxyContext): Promise<StartFileUploadResult> {
  checkUploadName(i.fileName);
  if (!Number.isSafeInteger(i.size) || i.size < 1 || i.size > LARGEST_SIZE) {
    throw new GalaxyValidationError(
      `size must be the file's size in bytes, a whole number from 1 to ${LARGEST_SIZE}. Nothing was sent to Galaxy.`,
    );
  }
  const { origin, prefix, route } = uploadRoute(ctx);
  const { response, error } = await rawRequest(
    ctx,
    "POST",
    route,
    {
      headers: {
        ...TUS_VERSION,
        "Upload-Length": String(i.size),
        // Galaxy's tus server needs a filetype too, as tus-upload.ts sends it.
        "Upload-Metadata": `filename ${metadataValue(i.fileName)},filetype ${metadataValue("application/octet-stream")}`,
      },
    },
    "open the upload",
  );
  const status = response.status;
  if (status === 413) {
    throw statusError(
      413,
      `Galaxy refused an upload of ${i.size} bytes: the file is larger than this Galaxy accepts (HTTP 413). ` +
        "Nothing was uploaded.",
    );
  }
  if (!response.ok) {
    throw statusError(status, `Galaxy did not open the upload (HTTP ${status})${galaxyReason(error)}. Nothing was uploaded.`);
  }
  // The address goes to whoever sends the bytes, so it has to be this Galaxy's upload route and
  // nothing else: Galaxy builds the Location from the Host it saw, which need not be the
  // configured URL, and a query or a second segment could point the bytes elsewhere.
  const kept = uploadPathIn(response.headers.get("location") ?? "", prefix);
  if (kept === undefined || kept.includes("?")) {
    throw new GalaxyConnectionError(
      "Galaxy named an upload address outside its upload route, so it was not passed on. Nothing was uploaded.",
    );
  }
  return {
    upload_url: `${origin}${kept}`,
    session_id: kept.slice(prefix.length),
    chunk_bytes: UPLOAD_CHUNK_BYTES,
    file_name: i.fileName,
    size: i.size,
  };
}

export const startFileUploadOp: Operation<typeof input, StartFileUploadResult> = {
  name: "start_file_upload",
  domain: "datasets",
  readOnly: false,
  summary:
    "Open a Galaxy upload for a file you send there yourself. It is for a file on your side rather than on " +
    "this server's machine, such as one attached to the conversation. Galaxy gives back an upload address. Send the file's bytes to it from " +
    "your own code environment, then call finish_file_upload to add the file to a history. The bytes go straight " +
    "to Galaxy: they pass through neither this server nor your context, and the address needs no API key -- it " +
    "is itself what lets the bytes in, so treat it like one. Sending: tus 1.0.0 PATCH requests to upload_url, in " +
    "order, each at most chunk_bytes long, with the headers Tus-Resumable: 1.0.0, Content-Type: " +
    "application/offset+octet-stream and Upload-Offset: the number of bytes already sent. Galaxy answers each " +
    "with the new Upload-Offset. Use this only when your code can reach the Galaxy server. For a file on this " +
    "server's machine use upload_file, and for a file on the web use upload_file_from_url.",
  input,
  run,
  project: (out) => ({
    message:
      `Opened an upload for ${out.file_name} (${out.size} bytes). Send the bytes to upload_url, ` +
      "then call finish_file_upload with session_id.",
  }),
};

register(startFileUploadOp as AnyOperation);

export const startFileUpload = (i: In, ctx: GalaxyContext) =>
  runOperation(startFileUploadOp, i as InputOf<typeof input>, ctx);
