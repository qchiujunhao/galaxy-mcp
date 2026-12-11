/**
 * What the upload operations share: the checks made before anything is sent, the raw requests
 * the typed client has no route for, how a refusal from Galaxy is worded, and the fetch request
 * that turns a finished upload into a dataset. Nothing here touches the bytes, so nothing here
 * needs Node.
 */

import type { GalaxyContext } from "../context";
import { classifyHttp, GalaxyConnectionError, GalaxyError, GalaxyValidationError } from "../errors";
import { legacyPost } from "../legacy";
import { UPLOAD_ROUTE } from "../upload-route";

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
 * This Galaxy's origin, the full path its uploads live under (for Galaxy's Location and the
 * address handed out), and the same route relative to baseUrl (for the client, which adds
 * baseUrl's own path itself). Both end with a slash.
 */
export function uploadRoute(ctx: GalaxyContext): { origin: string; prefix: string; route: string } {
  if (!ctx.baseUrl) throw new GalaxyConnectionError("baseUrl is required to upload a file", 400);
  const base = new URL(ctx.baseUrl);
  return {
    origin: base.origin,
    prefix: `${base.pathname.replace(/\/+$/, "")}${UPLOAD_ROUTE}/`,
    route: `${UPLOAD_ROUTE}/`,
  };
}

type Reply = { data?: unknown; error?: unknown; response: Response };
type Verb = (path: string, init?: unknown) => Promise<Reply>;

/**
 * One request on a route the typed client does not know, through that client -- so the key,
 * the no-redirect rule and the origin check come with it. A request that never got an answer is
 * worded as `doing` it; a redirect refused on the way keeps the client's own sentence.
 */
export async function rawRequest(
  ctx: GalaxyContext,
  method: "POST" | "HEAD",
  path: string,
  init: Record<string, unknown>,
  doing: string,
): Promise<Reply> {
  const verb = (method === "POST" ? ctx.client.POST : ctx.client.HEAD) as unknown as Verb;
  try {
    return await verb(path, { parseAs: "text", ...init });
  } catch (err) {
    if ((err as Error)?.name === "AbortError" || err instanceof GalaxyValidationError) throw err;
    if (err instanceof GalaxyError && err.http?.status) throw err;
    const said = err instanceof Error ? err.message : String(err);
    throw new GalaxyConnectionError(`Galaxy could not be reached to ${doing}: ${said}`, undefined, err);
  }
}

/** Galaxy's own err_msg, as a clause, when its reply has one. */
export function galaxyReason(error: unknown): string {
  let body = error;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      return "";
    }
  }
  const reason = body && typeof body === "object" ? (body as { err_msg?: unknown }).err_msg : undefined;
  return typeof reason === "string" && reason !== "" ? `: ${reason}` : "";
}

/** A sentence of our own about an HTTP answer, of the kind its status calls for. */
export function statusError(status: number, sentence: string): GalaxyError {
  const error = classifyHttp(status, undefined);
  error.message = sentence;
  return error;
}

/** Galaxy's answer to the fetch request that adds an upload: the new dataset and its job. */
export interface UploadResult {
  outputs?: unknown[];
  jobs?: unknown[];
  [k: string]: unknown;
}

/** Add a finished upload to a history through Galaxy's fetch API; without a history Galaxy picks its current one. */
export function addUpload(ctx: GalaxyContext, sessionId: string, fileName: string, historyId?: string): Promise<UploadResult> {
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
  };
  if (historyId) body["history_id"] = historyId;
  return legacyPost<UploadResult>(ctx, "/api/tools/fetch", { body });
}
