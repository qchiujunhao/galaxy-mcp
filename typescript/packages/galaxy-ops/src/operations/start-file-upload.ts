/**
 * start_file_upload -- open a resumable upload on Galaxy for bytes someone else will send.
 *
 * For a file on the caller's side of a remote server: the assistant's own code environment
 * sends the bytes straight to the address this returns, with tus PATCH requests, and
 * finish_file_upload then makes a dataset of them. The bytes never pass through this library,
 * and the API key never leaves it. Galaxy's own tus route opens an upload without checking the
 * key (a tusd hook in front of it may); the key is checked when finish_file_upload adds the
 * dataset, and until then the upload's own address is what lets the bytes in.
 */

import { z } from "zod";
import type { GalaxyContext } from "../context";
import { GalaxyConnectionError, GalaxyValidationError, httpError } from "../errors";
import { UPLOAD_CHUNK_BYTES, uploadPathIn } from "../upload-route";
import { register, runOperation } from "./registry";
import type { AnyOperation, InputOf, Operation } from "./types";
import {
  checkUploadName,
  LARGEST_SIZE,
  rawRequest,
  statusError,
  TUS_VERSION,
  uploadFailure,
  uploadRoute,
} from "./upload-common";

export interface StartFileUploadResult {
  upload_url: string;
  session_id: string;
  chunk_bytes: number;
}

const input = {
  fileName: z
    .string()
    .describe("The file's name without a folder, such as reads.fastq.gz; Galaxy names the dataset after it"),
  size: z
    .number()
    .int()
    .describe(
      "The file's size in bytes. Galaxy accepts exactly this many. A file over its limit is refused with " +
        "HTTP 413, when the upload opens or as the bytes arrive.",
    ),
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
  const { origin, prefix } = uploadRoute(ctx);
  const { response, error } = await rawRequest(
    ctx,
    "POST",
    prefix,
    {
      headers: {
        ...TUS_VERSION,
        "Upload-Length": String(i.size),
        // Galaxy's tus server needs a filetype too, as tus-upload.ts sends it.
        "Upload-Metadata": `filename ${metadataValue(i.fileName)},filetype ${metadataValue("application/octet-stream")}`,
      },
    },
  );
  const status = response.status;
  if (status === 413) {
    throw statusError(
      413,
      `Galaxy refused an upload of ${i.size} bytes: the file is larger than this Galaxy accepts (HTTP 413). ` +
        "Nothing was uploaded.",
    );
  }
  if (!response.ok) throw httpError(response, error);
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
  };
}

export const startFileUploadOp: Operation<typeof input, StartFileUploadResult> = {
  name: "start_file_upload",
  domain: "datasets",
  readOnly: false,
  summary:
    "Open a Galaxy upload for a file you send there yourself. It is for a file on your side rather than on " +
    "this server's machine, such as one attached to the conversation. Galaxy gives back an upload address. " +
    "Send the file's bytes to it from your own code environment, then call finish_file_upload to add the file to a history. The bytes go straight " +
    "to Galaxy: they pass through neither this server nor your context, and the address needs no API key -- it " +
    "is itself what lets the bytes in, so treat it like one. Sending: tus 1.0.0 PATCH requests to upload_url, in " +
    "order, each at most chunk_bytes long, with the headers Tus-Resumable: 1.0.0, Content-Type: " +
    "application/offset+octet-stream and Upload-Offset: the number of bytes already sent. Galaxy answers each " +
    "with the new Upload-Offset. Follow no redirect, on these or on a HEAD to resume: a 307 would resend the " +
    "bytes elsewhere. The bytes must be sent by code that can reach upload_url, such as a code " +
    "environment with network access to the Galaxy server. If yours cannot, do not call this: ask the user to " +
    "upload the file in Galaxy's web page, or use upload_file_from_url for a file that is already online.",
  input,
  run,
  project: (_out, i) => ({
    message:
      `Opened an upload for ${i.fileName} (${i.size} bytes). Send the bytes to upload_url, ` +
      "then call finish_file_upload with session_id.",
  }),
  failure: uploadFailure("Start file upload", (i) => ({ file_name: i.fileName })),
};

register(startFileUploadOp as AnyOperation);

export const startFileUpload = (i: In, ctx: GalaxyContext) =>
  runOperation(startFileUploadOp, i as InputOf<typeof input>, ctx);
