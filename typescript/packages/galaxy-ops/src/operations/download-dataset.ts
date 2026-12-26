import { randomUUID } from "node:crypto";
import { accessSync, constants, createWriteStream, openSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { chmod, rename, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import type { GalaxyContext } from "../context";
import { classifyHttp, GalaxyConnectionError, GalaxyError, GalaxyValidationError } from "../errors";
import { delay, nextInterval } from "../wait";
import { register, runOperation } from "./registry";
import type { AnyOperation, InputOf, Operation } from "./types";

export interface DownloadDatasetResult {
  dataset_id: string;
  file_path?: string;
  suggested_filename: string;
  content_available: boolean;
  file_size: number;
  dataset_info: {
    name?: string;
    extension?: string;
    state?: string;
    genome_build?: string;
    file_size?: number;
  };
}

interface DatasetMeta {
  id?: string;
  name?: string;
  file_ext?: string;
  state?: string;
  genome_build?: string;
  file_size?: number;
  [key: string]: unknown;
}

const input = {
  datasetId: z.string().describe("Dataset id to download"),
  filePath: z
    .string()
    .optional()
    .describe(
      "Local path to write the bytes to; omit it and the result is metadata and file_size only, " +
        "with no content",
    ),
  /**
   * Declared because Python declares it, and inert because Python's is inert.
   *
   * Python's `download_dataset` takes the argument and never reads it: both branches of its
   * body pass the literal `use_default_filename=False` to bioblend, so the value a caller
   * sends changes nothing there either. What it once meant survives as `suggested_filename`,
   * which the in-memory branch derives from the dataset's own name and extension and hands
   * back for the caller to use -- on both surfaces. Honouring it here instead would mean
   * writing a file into the caller's working directory that Python would not write, which is
   * a bigger divergence than the one it closes.
   */
  useDefaultFilename: z
    .boolean()
    .default(true)
    .describe(
      "Deprecated - use filePath for specific locations (default: true, ignored when filePath not provided)",
    ),
  requireOkState: z
    .boolean()
    .default(true)
    .describe(
      "Throw if dataset state != ok (default true); false downloads what Galaxy has in any state, " +
        "waiting first for a running dataset to finish",
    ),
};

type In = {
  datasetId: string;
  filePath?: string;
  useDefaultFilename?: boolean;
  requireOkState?: boolean;
};

/** Set by a Galaxy that leaves the sending to nginx or Apache: a 200 with no content of its own. */
const PROXY_OFFLOAD_HEADERS = ["X-Accel-Redirect", "X-Sendfile"];

/** `path` with its symlinks followed, for a file that need not exist yet. */
function resolveSymlinks(path: string): string {
  try {
    return realpathSync.native(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const directory = realpathSync.native(dirname(path));
  const file = join(directory, basename(path));
  let link: string;
  try {
    link = readlinkSync(file);
  } catch {
    return file; // Not a link: a new file.
  }
  return resolveSymlinks(isAbsolute(link) ? link : `${directory}${sep}${link}`);
}

function writable(path: string, mode = constants.W_OK): boolean {
  try {
    accessSync(path, mode);
    return true;
  } catch {
    return false;
  }
}

/**
 * Where a download lands and the mode of the file it replaces, or a refusal: the Python server's
 * checks and sentences. The finished file is moved into place, which would replace a device or a
 * read-only file that a plain write leaves alone.
 */
function downloadTarget(filePath: string, datasetId: string): { path: string; mode?: number } {
  const refuse = (why: string) => new GalaxyValidationError(`Failed to download dataset '${datasetId}': ${why}`);
  if (filePath.endsWith("/") || filePath.endsWith(sep)) {
    throw refuse(`'${filePath}' ends in a separator, so it names a directory.`);
  }
  let path: string;
  try {
    path = resolveSymlinks(filePath);
  } catch (err) {
    const { code, message } = err as NodeJS.ErrnoException;
    if (code === "ELOOP") throw refuse(`'${filePath}' is a symlink that does not resolve (a loop?).`);
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw refuse(`The directory for '${filePath}' does not exist.`);
    }
    if (code === "EACCES") throw refuse(`The directory for '${filePath}' is not writable.`);
    throw refuse(message);
  }
  const existing = statSync(path, { throwIfNoEntry: false });
  if (existing?.isDirectory()) throw refuse(`'${filePath}' is a directory, not a file path.`);
  if (existing && !existing.isFile()) throw refuse(`'${filePath}' exists and is not a regular file.`);
  if (existing && !writable(path)) throw refuse(`'${filePath}' exists and is not writable.`);
  if (!writable(dirname(path), constants.W_OK | constants.X_OK)) {
    throw refuse(`The directory for '${filePath}' is not writable.`);
  }
  return { path, mode: existing && existing.mode & 0o7777 };
}

/** Write the body beside the target and move it into place only once it is complete. */
async function saveBody(
  body: Readable,
  target: { path: string; mode?: number },
  signal?: AbortSignal,
): Promise<number> {
  const temporary = join(dirname(target.path), `.galaxy-mcp-download-${randomUUID()}.part`);
  // Not an awaited open: a body that fails before the pipeline listens would crash the process.
  const sink = createWriteStream(temporary, { fd: openSync(temporary, "wx", target.mode) });
  try {
    await pipeline(body, sink, { signal });
    // The umask may have taken bits off the mode given to open.
    if (target.mode !== undefined) await chmod(temporary, target.mode);
    await rename(temporary, target.path);
    return sink.bytesWritten;
  } catch (err) {
    await rm(temporary, { force: true });
    throw err;
  }
}

async function measureBody(body: Readable, signal?: AbortSignal): Promise<number> {
  let size = 0;
  await pipeline(
    body,
    async (chunks: AsyncIterable<Uint8Array>) => {
      for await (const chunk of chunks) size += chunk.length;
    },
    { signal },
  );
  return size;
}

/** A full disk is not Galaxy's failure, so only a dropped or cancelled transfer is `connection`. */
function downloadFailure(datasetId: string, err: NodeJS.ErrnoException): GalaxyError {
  const failed = `Failed to download dataset '${datasetId}':`;
  if (err.syscall) return new GalaxyError(`${failed} ${err.message}`);
  const said = `${failed} the transfer stopped before it was complete (${err.message})`;
  return new GalaxyConnectionError(said, undefined, err);
}

function proxyOffload(response: Response, datasetId: string): GalaxyError | undefined {
  const offload = PROXY_OFFLOAD_HEADERS.find((header) => response.headers.has(header));
  if (!offload) return undefined;
  return new GalaxyValidationError(
    `Failed to download dataset '${datasetId}': Galaxy handed this dataset to its web proxy to serve ` +
      `(${offload}), so the address this server connects to answered with no content. Connect through the ` +
      "proxy -- Galaxy's public URL -- instead of the application port.",
  );
}

async function showDataset(datasetId: string, ctx: GalaxyContext): Promise<DatasetMeta> {
  const { data, error, response } = await ctx.client.GET("/api/datasets/{dataset_id}", {
    params: { path: { dataset_id: datasetId } },
    signal: ctx.signal,
  });
  if (error || !data) throw classifyHttp(response.status, error);
  return data as DatasetMeta;
}

/**
 * The unfinished states Galaxy serves content in, a running dataset as far as it is written. It
 * refuses the others itself, saying why (ensure_dataset_on_disk in managers/datasets.py).
 */
const SERVED_UNFINISHED_STATES: unknown[] = ["running", "setting_metadata"];

/** The dataset once Galaxy would no longer serve it unfinished. */
async function waitForDataset(datasetId: string, ctx: GalaxyContext): Promise<DatasetMeta> {
  const start = Date.now();
  for (let attempt = 0; ; attempt++) {
    const dataset = await showDataset(datasetId, ctx);
    if (!SERVED_UNFINISHED_STATES.includes(dataset.state)) return dataset;
    if (Date.now() - start > ctx.poll.timeoutMs) {
      throw new GalaxyConnectionError(
        `Failed to download dataset '${datasetId}': timed out waiting for it to finish (state '${dataset.state}').`,
      );
    }
    // An abort only ends the pause: the next request then fails as any cancelled request does.
    await delay(nextInterval(attempt, ctx.poll), ctx.signal).catch(() => {});
  }
}

async function run(i: In, ctx: GalaxyContext): Promise<DownloadDatasetResult> {
  const target = i.filePath ? downloadTarget(i.filePath, i.datasetId) : undefined;

  const m = await (i.requireOkState === false ? waitForDataset : showDataset)(i.datasetId, ctx);
  const state = m.state;
  const ext = m.file_ext ?? "dat";
  const name = m.name ?? i.datasetId;

  if (i.requireOkState !== false && state !== "ok") {
    // The Python server's sentence, spelling included.
    throw new GalaxyConnectionError(
      `Failed to download dataset '${i.datasetId}': Dataset '${i.datasetId}' is in state '${state}', not 'ok'. ` +
        "Set require_ok_state=False to download anyway.",
      409,
    );
  }

  // legacyGet always parses JSON, and the bindings type this route without its parameters, so
  // the client is called directly and untyped.
  const { data, error, response } = await (ctx.client.GET as any)("/api/datasets/{dataset_id}/display", {
    params: { path: { dataset_id: i.datasetId }, query: { to_ext: ext } },
    parseAs: "stream",
    signal: ctx.signal,
  });
  const refusal = response.status === 200 ? proxyOffload(response, i.datasetId) : classifyHttp(response.status, error);
  if (refusal) {
    // An unread body holds the connection open; one that already failed has nothing left to close.
    await data?.cancel().catch(() => {});
    throw refusal;
  }

  // openapi-fetch gives no body for a reply of length 0, which is an empty dataset.
  const body = data ? Readable.fromWeb(data) : Readable.from([]);
  let file_size: number;
  try {
    // The signal goes to the body too: once the reply's headers are in, the request may be
    // garbage collected, and its signal with it.
    file_size = target ? await saveBody(body, target, ctx.signal) : await measureBody(body, ctx.signal);
  } catch (err) {
    throw downloadFailure(i.datasetId, err as NodeJS.ErrnoException);
  } finally {
    body.destroy(); // Closes the connection when the file could not even be opened.
  }

  // Build suggested filename
  const dotExt = `.${ext}`;
  const suggested_filename = name.endsWith(dotExt) ? name : `${name}${dotExt}`;

  const dataset_info = {
    name: m.name,
    extension: ext,
    state,
    genome_build: m.genome_build,
    file_size: m.file_size,
  };

  if (i.filePath) {
    return {
      dataset_id: i.datasetId,
      file_path: i.filePath,
      suggested_filename,
      content_available: false,
      file_size,
      dataset_info,
    };
  }

  // No filePath, so the body is measured and dropped -- `content_available` says the fetch
  // worked, not that the bytes are in here. Python answers the same way (its in-memory branch
  // returns the length and not the content), so filePath is the only route to the bytes on
  // either surface.
  return {
    dataset_id: i.datasetId,
    suggested_filename,
    content_available: true,
    file_size,
    dataset_info,
  };
}

export const downloadDatasetOp: Operation<typeof input, DownloadDatasetResult> = {
  name: "download_dataset",
  domain: "datasets",
  /**
   * Not read-only, because `readOnlyHint` is about the environment, not about Galaxy.
   *
   * Nothing here creates, changes or deletes anything on the SERVER -- it is two GETs, and
   * Python's `read` tag says that much, since the tags only gate
   * GALAXY_MCP_INCLUDE/EXCLUDE_TAGS. The MCP hint is not scoped that way: the SDK defines it
   * as a tool that "does not modify its environment", and with `filePath` this one overwrites
   * whatever file is at that path. Clients gate approval on the hint, so a true here would be
   * a false annotation -- and the description disclosing the overwrite does not correct it.
   * Dannon's call (2026-09-26): the hint stays false and the registry records the mismatch
   * with Python's tag as intentional, because each flag is right about its own scope.
   */
  readOnly: false,
  summary:
    "Download a dataset's content by id. With filePath the bytes are written to that local " +
    "path, overwriting what is there, and that is the only way to get them. Without filePath " +
    "the content is fetched and discarded: the result is metadata only -- file_size, " +
    "content_available, and the dataset's name, extension, state and genome build -- with no " +
    "content in it. Nothing on the Galaxy server is changed either way.",
  input,
  run,
  project: (out, i) => ({
    message: `Dataset ${i.datasetId} (${out.dataset_info.state})${out.file_path ? " -> " + out.file_path : ""}`,
  }),
};

register(downloadDatasetOp as AnyOperation);

export const downloadDataset = (i: In, ctx: GalaxyContext) => runOperation(downloadDatasetOp, i as InputOf<typeof input>, ctx);
