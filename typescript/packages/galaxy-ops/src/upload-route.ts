/**
 * Galaxy's resumable-upload route, and the check that a Location names an upload on it.
 *
 * Shared by the upload this library performs itself (tus-upload.ts, Node only) and by the
 * upload it opens for someone else to send (start-file-upload.ts, anywhere), so it may not
 * import anything only Node has.
 */

export const UPLOAD_ROUTE = "/api/upload/resumable_upload";

/**
 * Where a Galaxy's uploads go, from its configured URL: the origin, and the path uploads live under
 * with a trailing slash. Read off the whole upload URL as the client sends it (no query or
 * fragment, the base's trailing slashes dropped, the route appended), so a path with dot segments
 * resolves as the requests do. contract/upload-route.json lists the cases.
 */
export function uploadRouteOf(baseUrl: string): { origin: string; prefix: string } {
  const upload = new URL(`${baseUrl.split(/[?#]/, 1)[0]!.replace(/\/+$/, "")}${UPLOAD_ROUTE}/`);
  return { origin: upload.origin, prefix: upload.pathname };
}

/** How many bytes one PATCH should carry: bioblend's chunk size for the same upload. */
export const UPLOAD_CHUNK_BYTES = 10_000_000;

/**
 * The upload's path and query, if `location` names an upload under `prefix`; else undefined.
 *
 * Decided on the raw string, before any URL parser has had the chance to collapse a `..` or
 * a `%2e%2e` into a path that looks fine. Strict on purpose: Galaxy's upload ids are one plain
 * segment, so anything that needs dots, slashes, escapes or backslashes to spell is refused.
 * The fragment is dropped (it is never sent anyway); the query is kept, since it belongs to
 * the upload and goes to the configured origin with everything else.
 */
export function uploadPathIn(location: string, prefix: string): string | undefined {
  const noFragment = location.split("#")[0]!;
  const authority = /^(?:[A-Za-z][A-Za-z0-9+.-]*:)?\/\/[^/?#\\]*/.exec(noFragment);
  const rest = authority ? noFragment.slice(authority[0].length) : noFragment;
  const q = rest.indexOf("?");
  const path = q === -1 ? rest : rest.slice(0, q);
  const query = q === -1 ? "" : rest.slice(q);
  if (!path.startsWith(prefix)) return undefined;
  if (!/^[A-Za-z0-9_-]+$/.test(path.slice(prefix.length))) return undefined;
  return path + query;
}
