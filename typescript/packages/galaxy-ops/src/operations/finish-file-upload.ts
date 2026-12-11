/**
 * finish_file_upload -- make a dataset of an upload start_file_upload opened, once it is whole.
 *
 * Galaxy is asked how much of the upload it has before anything is created: a partial upload
 * would otherwise become a dataset cut short without a word.
 */

import { z } from "zod";
import type { GalaxyContext } from "../context";
import { GalaxyError, GalaxyValidationError } from "../errors";
import { register, runOperation } from "./registry";
import type { AnyOperation, InputOf, Operation } from "./types";
import { checkUploadName, galaxyReason, rawRequest, statusError, TUS_VERSION, UPLOAD_SESSION, uploadRoute } from "./upload-common";

export interface FinishFileUploadResult {
  outputs?: unknown[];
  jobs?: unknown[];
  [k: string]: unknown;
}

const input = {
  historyId: z.string().describe("Encoded id of the history that receives the dataset"),
  sessionId: z.string().describe("The session_id start_file_upload returned"),
  fileName: z.string().describe("Name for the new dataset, without a folder, such as reads.fastq.gz"),
};
type In = { historyId: string; sessionId: string; fileName: string };

const DIGITS = /^[0-9]+$/;

async function run(i: In, ctx: GalaxyContext): Promise<FinishFileUploadResult> {
  checkUploadName(i.fileName);
  if (!UPLOAD_SESSION.test(i.sessionId)) {
    throw new GalaxyValidationError(
      "session_id must be the session_id start_file_upload returned. Nothing was sent to Galaxy.",
    );
  }
  const { prefix } = uploadRoute(ctx);
  const head = await rawRequest(ctx, "HEAD", `${prefix}${i.sessionId}`, { headers: TUS_VERSION }, "check the upload");
  const received = head.response.headers.get("upload-offset") ?? "";
  const expected = head.response.headers.get("upload-length") ?? "";
  if (!head.response.ok || !DIGITS.test(received) || !DIGITS.test(expected)) {
    throw statusError(
      head.response.ok ? 404 : head.response.status,
      "Galaxy has no upload with this session_id; it may have expired. Start again with start_file_upload. " +
        "No dataset was created.",
    );
  }
  if (received !== expected) {
    throw new GalaxyValidationError(
      `The upload is incomplete: Galaxy has ${BigInt(received)} of ${BigInt(expected)} bytes. Send the rest to ` +
        "upload_url from that offset, then call finish_file_upload again. No dataset was created.",
    );
  }

  // Galaxy's fetch API, with the same element upload_file sends for a file it uploaded.
  const body = {
    history_id: i.historyId,
    targets: [
      {
        destination: { type: "hdas" },
        elements: [
          { src: "files", ext: "auto", dbkey: "?", to_posix_lines: true, space_to_tab: false, name: i.fileName },
        ],
      },
    ],
    "files_0|file_data": { session_id: i.sessionId, name: i.fileName },
    auto_decompress: false,
  };
  const { data, error, response } = await rawRequest(
    ctx,
    "POST",
    "/api/tools/fetch",
    { body, parseAs: "json" },
    "add the upload",
  );
  if (!response.ok) {
    throw statusError(
      response.status,
      `Galaxy did not add the upload to the history (HTTP ${response.status})${galaxyReason(error)}. ` +
        "The upload is still there: call finish_file_upload again once that is fixed.",
    );
  }
  if (data === null || typeof data !== "object") {
    throw new GalaxyError("Galaxy answered the upload with no record of it.");
  }
  return data as FinishFileUploadResult;
}

export const finishFileUploadOp: Operation<typeof input, FinishFileUploadResult> = {
  name: "finish_file_upload",
  domain: "datasets",
  readOnly: false,
  summary:
    "Make a dataset of a finished upload. Call it once every byte sent with start_file_upload is in. Galaxy is " +
    "asked how much it has first: an upload that is not complete creates nothing and says how many bytes " +
    "arrived, so it can be resumed from there. Galaxy detects the file's format.",
  input,
  run,
  project: (out, i) => ({
    message: `Galaxy is adding ${i.fileName} to history ${i.historyId} (${Array.isArray(out.jobs) ? out.jobs.length : 0} job(s)).`,
  }),
};

register(finishFileUploadOp as AnyOperation);

export const finishFileUpload = (i: In, ctx: GalaxyContext) =>
  runOperation(finishFileUploadOp, i as InputOf<typeof input>, ctx);
