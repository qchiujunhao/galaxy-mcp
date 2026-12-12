/**
 * What the upload operations share: the checks made before anything is sent, the raw requests
 * the typed client has no route for, how a failure is worded, and the fetch request
 * that turns a finished upload into a dataset. Nothing here touches the bytes, so nothing here
 * needs Node.
 */

import type { GalaxyContext } from "../context";
import { classifyHttp, GalaxyConnectionError, GalaxyError, GalaxyValidationError, httpError, isRedirectStatus } from "../errors";
import type { FailureContract } from "./types";
import { legacyPost } from "../legacy";
import { uploadRouteOf } from "../upload-route";

export const UPLOAD_NAME_MAX = 255;
export const LARGEST_SIZE = Number.MAX_SAFE_INTEGER;
export const UPLOAD_SESSION = /^[A-Za-z0-9_-]{1,200}$/;
export const TUS_VERSION = { "Tus-Resumable": "1.0.0" } as const;

/** Refuses a name Galaxy cannot keep as given; the same check, in the same words, on both servers. */
export function checkUploadName(fileName: string): void {
  // Counted in code points, as the other server counts a string.
  const length = [...fileName].length;
  if (length === 0 || length > UPLOAD_NAME_MAX || /[/\\\p{Cc}]/u.test(fileName)) {
    throw new GalaxyValidationError(
      `file_name must be a file name of 1 to ${UPLOAD_NAME_MAX} characters, without a folder or control ` +
        "characters, such as reads.fastq.gz. Nothing was sent to Galaxy.",
    );
  }
}

/**
 * This Galaxy's origin and the full path its uploads live under, ending with a slash: where
 * the creation POST and the finishing HEAD go, what Galaxy's Location must sit under, and
 * the address handed out.
 */
export function uploadRoute(ctx: GalaxyContext): { origin: string; prefix: string } {
  if (!ctx.baseUrl) throw new GalaxyConnectionError("baseUrl is required to upload a file", 400);
  return uploadRouteOf(ctx.baseUrl);
}

type Reply = { data?: unknown; error?: unknown; response: Response };
type Verb = (path: string, init?: unknown) => Promise<Reply>;

/**
 * One request on a route the typed client does not know, through that client -- so the key,
 * the no-redirect rule, the origin check and the wording of a failure come with it. The reply
 * is handed back whatever its status: these routes answer in headers, which the caller reads.
 */
export function rawRequest(
  ctx: GalaxyContext,
  method: "POST" | "HEAD",
  path: string,
  init: Record<string, unknown>,
): Promise<Reply> {
  const verb = (method === "POST" ? ctx.client.POST : ctx.client.HEAD) as unknown as Verb;
  // To the upload route itself, as uploadRoute spells it, rather than under the configured URL
  // as typed: the two differ for a URL with a query, a fragment or trailing slashes.
  const { origin } = uploadRoute(ctx);
  return verb(path, { parseAs: "text", baseUrl: origin, ...init });
}

/**
 * How an upload op's HTTP failures are worded, as server.py words them: format_error around the
 * library's text -- requests' for the tus routes, bioblend's for the fetch -- and a refused
 * redirect on its own, as the Python server raises it.
 */
export function uploadFailure<Input>(action: string, context: (i: Input) => Record<string, unknown>): FailureContract<Input> {
  return {
    shape: (facts) => (facts.url.includes("/api/tools/fetch") ? "bioblend-write" : "raise-for-status"),
    action,
    context,
    sentence: (text, status) => (status !== null && isRedirectStatus(status) ? text : undefined),
  };
}

/** A sentence of our own about an HTTP answer, of the kind its status calls for. */
export function statusError(status: number, sentence: string): GalaxyError {
  const error = classifyHttp(status, undefined);
  error.message = sentence;
  return error;
}

/**
 * The history an upload goes to: the one named, or else the user's most recently used, as the
 * Python server picks. Asked before any bytes are sent, since Galaxy's fetch API needs one.
 * Galaxy answers 404 when the account has none, and can return an archived one, which takes no
 * new datasets.
 */
export async function uploadHistory(ctx: GalaxyContext, historyId?: string): Promise<string> {
  if (historyId !== undefined) return historyId;
  const { data, error, response } = await (ctx.client.GET as unknown as Verb)("/api/histories/most_recently_used", {});
  const none = response.status === 404;
  if (!none && (error || response.status < 200 || response.status >= 300)) throw httpError(response, error);
  const recent = none ? undefined : (data as { id?: unknown; name?: unknown; archived?: unknown } | null | undefined);
  if (typeof recent?.id !== "string") {
    throw new GalaxyValidationError(
      "Failed to upload file: This account has no history to upload into. Create one with create_history, " +
        "or pass history_id. Nothing was uploaded.",
    );
  }
  if (recent.archived === true) {
    throw new GalaxyValidationError(
      `Failed to upload file: The most recently used history, '${String(recent.name)}', is archived and takes ` +
        "no new datasets. Pass history_id, or create one with create_history. Nothing was uploaded.",
    );
  }
  return recent.id;
}

/** Galaxy's answer to the fetch request that adds an upload: the new dataset and its job. */
export interface UploadResult {
  outputs?: unknown[];
  jobs?: unknown[];
  [k: string]: unknown;
}

/** Add a finished upload to a history through Galaxy's fetch API. */
export function addUpload(ctx: GalaxyContext, sessionId: string, fileName: string, historyId: string): Promise<UploadResult> {
  const body: Record<string, unknown> = {
    targets: [
      {
        destination: { type: "hdas" },
        elements: [
          { src: "files", ext: "auto", dbkey: "?", to_posix_lines: true, space_to_tab: false, name: fileName },
        ],
      },
    ],
    "files_0|file_data": { session_id: sessionId, name: fileName },
    auto_decompress: false,
    history_id: historyId,
  };
  return legacyPost<UploadResult>(ctx, "/api/tools/fetch", { body });
}
