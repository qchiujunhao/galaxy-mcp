import { z } from "zod";
import type { GetJson } from "../bindings";
import type { GalaxyContext } from "../context";
import { httpError, GalaxyValidationError } from "../errors";
import { httpFailureFacts } from "../http-failure";
import { pyLibraryText } from "../python-failure";
import { pyGet, pyStr } from "../python-values";
import { OUTPUT_BUDGET_BYTES } from "./pagination";
import { register, runOperation } from "./registry";
import type { AnyOperation, InputOf, Operation } from "./types";

export type DatasetDetail = GetJson<"/api/datasets/{dataset_id}">;

/**
 * Galaxy's own text peek, sliced to `preview_lines`.
 *
 * Three shapes, exactly as Python's tool returns them: the text case carries every key;
 * a datatype Galaxy has no text preview for carries `lines: null`, `error` and Galaxy's
 * flag; and a peek that could not be taken at all -- the fetch failed, what came back was
 * not the JSON object the route promises, or it could not be sliced into lines -- carries
 * only `lines: null` and `error`.
 */
export interface DatasetPreview {
  /** The sliced text, or null when there is none to show. */
  lines: string | null;
  /** How many lines that came to. */
  preview_lines?: number;
  /** Our line slice dropped some of the text Galaxy sent. */
  truncated?: boolean;
  /**
   * Galaxy's own `truncated` flag, verbatim. Galaxy sets it from the stored byte size while
   * reading up to 1,000,000 decoded characters, and those two disagree in both directions:
   * compressed text can be clipped with the flag false, and uncompressed multibyte text can
   * come back whole with the flag true. Read it as what Galaxy said, not as a statement
   * about how much of the dataset this is.
   */
  content_truncated_by_galaxy?: boolean;
  /** Why there are no lines. */
  error?: string;
  /** With offset: the byte to pass as offset for the next lines, or null at the end. */
  next_offset?: number | null;
  /** With offset: the one line returned is longer than a read and was cut; the rest starts at next_offset. */
  line_cut?: boolean;
  /** With offset: bytes that are not UTF-8 are shown as U+FFFD. */
  invalid_utf8_replaced?: boolean;
}

/**
 * The dataset record wrapped, with the preview alongside it when one was asked for and taken.
 *
 * Python answers with `{dataset, dataset_id}` and puts `preview` beside them, rather than
 * spreading Galaxy's record at the top level: `data.state` is then a field of the wrapper
 * and not of the dataset, and a Galaxy that grew a `preview` or a `dataset_id` field of its
 * own could not collide with either. `dataset_id` is the ARGUMENT, so it is there even for
 * a record that carries no id.
 *
 * Galaxy's OpenAPI types this route's 200 body as `unknown`, so `DatasetDetail` carries no
 * fields to intersect with and the record is carried as a plain object instead.
 */
export interface DatasetDetailsResult {
  dataset: Record<string, unknown>;
  dataset_id: string;
  preview?: DatasetPreview;
}

const DEFAULT_PREVIEW_LINES = 10;

/**
 * What a read from an offset leaves out of OUTPUT_BUDGET_BYTES for the preview's own keys and
 * numbers. The rest, after the dataset record, is the budget for the text, counted as the text
 * takes up in the JSON result (jsonTextSize). server.py's PREVIEW_KEYS_BYTES.
 */
export const PREVIEW_KEYS_BYTES = 200;

const input = {
  datasetId: z.string().describe("Encoded dataset id"),
  includePreview: z
    .boolean()
    .default(true)
    .describe(
      "Whether to include a preview of the dataset content showing first N lines " +
        "(default: true, only works for datasets in 'ok' state)",
    ),
  previewLines: z
    .number()
    .int()
    .default(DEFAULT_PREVIEW_LINES)
    .describe(`Number of lines to include in the content preview (default: ${DEFAULT_PREVIEW_LINES})`),
  offset: z
    .number()
    .int()
    .nullish()
    .describe(
      "Read the dataset from this byte instead: 0 for the start, then the preview's next_offset " +
        "to go on. Each read returns up to previewLines whole lines, as many as fit in the result",
    ),
};
type In = { datasetId: string; includePreview?: boolean; previewLines?: number; offset?: number | null };

/**
 * A JSON object, which is what Python's `body.get(...)` needs -- not a list, a string, a
 * number or null.
 */
function isJsonObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** What Galaxy sent instead, named for the preview error. */
function bodyKind(v: unknown): string {
  if (v === undefined) return "no body";
  if (v === null) return "null";
  if (Array.isArray(v)) return "an array";
  return `a ${typeof v}`;
}

/**
 * Galaxy's bounded text route, not the dataset.
 *
 * `get_content_as_text` reads at most about a megabyte from the start of the file
 * (`hda_manager.text_data`, MAX_PEEK_SIZE), so a ten-line preview of a 5 GB dataset costs
 * a megabyte rather than 5 GB. Python wraps the fetch, the parse AND the line slice in one
 * try/except and reports the failure in the preview rather than failing the call, and so
 * does this: nothing the peek can do costs the caller the metadata it came for.
 */
async function previewFor(
  ctx: GalaxyContext,
  datasetId: string,
  previewLines: number,
): Promise<DatasetPreview> {
  try {
    const { data, error, response } = await ctx.client.GET(
      "/api/datasets/{dataset_id}/get_content_as_text",
      { params: { path: { dataset_id: datasetId } } },
    );
    const httpOk = response.status >= 200 && response.status < 300;
    if (error || !httpOk) throw httpError(response, error);
    // Python reads the reply with `body.get("item_data")`, so a 200 whose JSON is not an
    // object -- a list, a string, a number, null -- raises AttributeError there and comes back
    // as the preview error. Reading fields off one of those here instead would find them all
    // undefined and report a malformed reply as a datatype Galaxy cannot preview.
    if (!isJsonObject(data)) {
      throw new Error(`Galaxy sent ${bodyKind(data)} where the preview needs a JSON object`);
    }

    const cutByGalaxy = Boolean(data.truncated);
    // Read as unknown although the bindings type it `string | null`, because a 200 the
    // schema says cannot happen must not be the one thing that takes the whole call down.
    const itemData: unknown = data.item_data;
    if (itemData == null) {
      // text_data returns nothing for a datatype that is not text, and for a file that is
      // not where Galaxy expects it.
      return {
        lines: null,
        error: "No text preview: Galaxy previews text datatypes only",
        content_truncated_by_galaxy: cutByGalaxy,
      };
    }
    if (typeof itemData !== "string") {
      // Python reaches `content_str.split` and raises AttributeError here, which its own
      // except turns into the preview error below. Same answer, said out loud.
      throw new Error(`Galaxy sent item_data as ${typeof itemData}, not text`);
    }
    if (!Number.isInteger(previewLines)) {
      // Python slices with preview_lines as it stands, so a fractional or NaN one raises
      // TypeError from the slice and lands in the same except. Checked in the same place --
      // after the null case, which Python answers without ever slicing -- so both surfaces
      // report it the same way. A negative one is not an error on either side: it slices
      // from the end in Python and in JS alike.
      throw new Error(`preview_lines must be a whole number of lines, not ${previewLines}`);
    }

    // No total_lines: it only ever meant something while the whole file was downloaded, and
    // counting the lines of a peek reads as a count of the dataset.
    const all = itemData.split("\n");
    return {
      lines: all.slice(0, previewLines).join("\n"),
      preview_lines: Math.min(previewLines, all.length),
      truncated: all.length > previewLines,
      content_truncated_by_galaxy: cutByGalaxy,
    };
  } catch (e) {
    return { lines: null, error: `Preview unavailable: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/**
 * The bytes `text` takes up inside a JSON string, as JSON.stringify and pydantic write it: its
 * UTF-8 length, plus one for a quote, a backslash, or \b \t \n \f \r, each two bytes there, and
 * five for any other control character, six there (\u0000). server.py's `_json_text_size`.
 */
function jsonTextSize(text: string): number {
  let size = new TextEncoder().encode(text).length;
  for (let k = 0; k < text.length; k += 1) {
    const c = text.charCodeAt(k);
    if (c === 0x22 || c === 0x5c || c === 8 || c === 9 || c === 10 || c === 12 || c === 13) size += 1;
    else if (c < 0x20) size += 5;
  }
  return size;
}

/**
 * At least the bytes `value` takes up as compact JSON, counted alike by both servers.
 *
 * A number counts 24, the longest a double is written in: the two servers write numbers
 * differently (pydantic 1.0 and 1e-05, JavaScript 1 and 0.00001), and a page measured with
 * either would end a few bytes apart. server.py's `_json_size`, so change both.
 */
function jsonSize(value: unknown): number {
  if (value === null || value === true) return 4;
  if (value === false) return 5;
  if (typeof value === "number") return 24;
  if (typeof value === "string") return jsonTextSize(value) + 2;
  const items = Array.isArray(value)
    ? value.map(jsonSize)
    : Object.entries(value as Record<string, unknown>).map(([key, item]) => jsonSize(key) + 1 + jsonSize(item));
  return 2 + items.reduce((a, b) => a + b, 0) + Math.max(items.length - 1, 0);
}

/**
 * At most what one byte of a cut line takes up in the result: a byte outside ASCII is counted
 * three, as the replacement character it may be decoded to. server.py's `_byte_json_size`.
 */
const byteJsonSize = (byte: number): number => (byte >= 0x80 ? 3 : jsonTextSize(String.fromCharCode(byte)));

/** UTF-8 with each byte that is not UTF-8 shown as U+FFFD, as Python's "replace" does. */
const lenient = new TextDecoder("utf-8", { ignoreBOM: true });

/**
 * Up to previewLines whole lines of the dataset from byte `offset`, and where to go on.
 *
 * server.py's `_preview_from_offset`, byte for byte, so change both. get_content_as_text only
 * reads from the start, so this asks /display -- the raw file, which Galaxy and its proxy serve
 * with byte ranges -- for budget bytes and one more, ending at the dataset's size
 * because Galaxy before 26.1.2 refuses a range that runs past the end. A line that does not fit
 * is left for the next read, so next_offset is the start of a line, unless one line alone is over
 * the budget: that line is cut on a character boundary, so the read still moves on. A failure is
 * reported in the preview, as the peek's is.
 */
async function previewFromOffset(
  ctx: GalaxyContext,
  datasetId: string,
  size: number,
  offset: number,
  previewLines: number,
  budget: number,
): Promise<DatasetPreview> {
  try {
    if (offset >= size) {
      throw new Error(`offset ${offset} is at or past the end of the dataset (${size} bytes)`);
    }
    if (budget < 1) throw new Error("the dataset record leaves no room in the result for its content");
    const last = Math.min(offset + budget, size - 1);
    const { response } = await ctx.client.GET("/api/datasets/{history_content_id}/display", {
      params: { path: { history_content_id: datasetId } },
      // Uncompressed, because a proxy that compresses the reply (nginx, for a text/plain
      // dataset) drops the range and sends the whole file. A browser does not let a page set
      // Accept-Encoding, so there such a proxy gets the read reported as an error (see
      // index.browser.ts).
      headers: { Range: `bytes=${offset}-${last}`, "Accept-Encoding": "identity" },
      // A stream, so a Galaxy that ignored the range is not read to the end.
      parseAs: "stream",
    });
    // requests' raise_for_status text, which is what the Python side reports.
    if (!response.ok) throw new Error(pyLibraryText("raise-for-status", httpFailureFacts(response)!));
    if (response.status !== 206) {
      await response.body?.cancel();
      throw new Error(`Galaxy answered the range request with HTTP ${response.status}`);
    }
    // The file's own size, which is what the reply was cut to: the record's file_size is only
    // where the range was asked to end.
    // A missing header, or one with no size ("bytes 0-9/*", or one a browser does not expose
    // across origins), cannot say where the dataset ends, so no next_offset could be trusted.
    const found = /^bytes \d+-\d+\/(\d+)$/.exec(response.headers.get("content-range") ?? "");
    if (!found) {
      await response.body?.cancel();
      throw new Error("Galaxy's range reply does not give the dataset's size in Content-Range");
    }
    const total = Number(found[1]);
    const data = new Uint8Array(await response.arrayBuffer());
    const window = data.subarray(0, budget);
    const more = offset + window.length < total;
    let end = 0;
    let spent = 0;
    let taken = 0;
    let lineCut = false;
    while (taken < previewLines) {
      const newline = window.indexOf(10, end);
      if (newline < 0 && (more || end === window.length)) break;
      // Without a newline, this is the dataset's last line, with none after it.
      const stop = newline >= 0 ? newline + 1 : window.length;
      const cost = jsonTextSize(lenient.decode(window.subarray(end, stop)));
      if (spent + cost > budget) break;
      spent += cost;
      end = stop;
      taken += 1;
    }
    if (taken === 0) {
      // The first line alone is over the budget: as much of it as fits, cut back to the start
      // of the character the cut would split. The byte after the cut is a continuation byte
      // only if the cut is inside a character; a reply shorter than its range has no byte after
      // it to look at.
      while (end < window.length) {
        spent += byteJsonSize(window[end]!);
        if (spent > budget) break;
        end += 1;
      }
      while (end > 0 && end < data.length && (data[end]! & 0xc0) === 0x80) end -= 1;
      taken = 1;
      lineCut = true;
    }
    // A next_offset equal to the offset would send a caller round in a loop.
    if (end === 0) throw new Error(`nothing could be read from offset ${offset}`);
    // Only the bytes the page returns: a NUL further on is the next page's to report.
    if (data.subarray(0, end).includes(0)) {
      throw new Error(
        `the bytes from offset ${offset} hold a NUL byte: this is binary data, as in a ` +
          "compressed or non-text dataset, and offset reads text only",
      );
    }
    // A byte that is not UTF-8 (a Latin-1 letter in a table, say, or the rest of a character an
    // offset fell inside) is shown as U+FFFD and said, rather than failing the page and leaving
    // no next_offset to read past it. ignoreBOM keeps a leading U+FEFF, as Python's codec does.
    const bytes = data.subarray(0, end);
    let text: string;
    let replaced = false;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      text = lenient.decode(bytes);
      replaced = true;
    }
    return {
      lines: text.endsWith("\n") ? text.slice(0, -1) : text,
      preview_lines: taken,
      next_offset: offset + end < total ? offset + end : null,
      line_cut: lineCut,
      invalid_utf8_replaced: replaced,
    };
  } catch (e) {
    return { lines: null, error: `Preview unavailable: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/**
 * What to say when the dataset could not be read: possibly that it is not a dataset.
 *
 * server.py, get_dataset_details: before reporting the failure it asks the collections API
 * about the same id, and answers with the collection it found instead -- because handing a
 * collection id to this tool is the common mistake, and "not found" sends the caller looking
 * for a dataset that was never the thing they had. The probe is best-effort on both sides: a
 * probe that fails leaves the original failure to speak.
 */
async function notADataset(
  ctx: GalaxyContext,
  datasetId: string,
  failure: Error,
): Promise<Error> {
  try {
    const { data, error } = await ctx.client.GET("/api/dataset_collections/{hdca_id}", {
      params: { path: { hdca_id: datasetId }, query: { instance_type: "history" } },
    });
    if (error || !data) return failure;
    const name = pyStr(pyGet(data as Record<string, unknown>, "name", "Unknown"));
    return new GalaxyValidationError(
      `The ID '${datasetId}' is a dataset collection, not a dataset. ` +
        `Collection name: '${name}'. ` +
        "Use get_collection_details(collection_id) to inspect dataset " +
        "collections and their members.",
    );
  } catch {
    return failure;
  }
}

/**
 * server.py, get_dataset_details: the dataset's own name through dict.get, so a record with no
 * name is named by the id that was asked for.
 */
const detailsMessage = (d: DatasetDetailsResult): string =>
  `Retrieved details for dataset '${pyStr(pyGet(d.dataset, "name", d.dataset_id))}'`;

async function run(i: In, ctx: GalaxyContext): Promise<DatasetDetailsResult> {
  const previewLines = i.previewLines ?? DEFAULT_PREVIEW_LINES;
  // server.py, get_dataset_details: refused before anything is sent, and worded whole, as the
  // other reads do. The integer checks are for a programmatic caller who came in past zod.
  if (i.offset != null) {
    if (!Number.isInteger(i.offset) || i.offset < 0) {
      throw new GalaxyValidationError(`offset must be 0 or greater (got ${i.offset})`);
    }
    if (!Number.isInteger(previewLines) || previewLines < 1) {
      throw new GalaxyValidationError(
        `preview_lines must be at least 1 when offset is given (got ${previewLines})`,
      );
    }
    if (i.includePreview === false) {
      throw new GalaxyValidationError("offset reads into the preview, so it needs include_preview");
    }
  }
  const { data, error, response } = await ctx.client.GET("/api/datasets/{dataset_id}", {
    params: { path: { dataset_id: i.datasetId } },
  });
  if (error || !data) throw await notADataset(ctx, i.datasetId, httpError(response, error));
  const dataset = data as DatasetDetail;

  const includePreview = i.includePreview ?? true;
  const payload = dataset as Record<string, unknown>;
  const wrapped: DatasetDetailsResult = { dataset: payload, dataset_id: i.datasetId };
  if (i.offset != null && payload.state !== "ok") {
    // server.py, get_dataset_details: said, so a caller paging through the dataset learns why no
    // page came back.
    return {
      ...wrapped,
      preview: { lines: null, error: `No preview: the dataset is in the '${pyStr(payload.state)}' state, not 'ok'` },
    };
  }
  if (!includePreview || payload.state !== "ok") return wrapped;

  let preview: DatasetPreview;
  if (i.offset != null) {
    // server.py, _offset_read_budget: the text gets what the result without it leaves of the
    // budget. A record can be large (a VCF's sample names, a wide table's column metadata).
    const envelope = { data: wrapped, success: true, message: detailsMessage(wrapped), count: null, pagination: null };
    const budget = OUTPUT_BUDGET_BYTES - PREVIEW_KEYS_BYTES - jsonSize(envelope);
    preview = await previewFromOffset(ctx, i.datasetId, payload.file_size as number, i.offset, previewLines, budget);
  } else {
    preview = await previewFor(ctx, i.datasetId, previewLines);
  }
  return { ...wrapped, preview };
}

export const getDatasetDetailsOp: Operation<typeof input, DatasetDetailsResult> = {
  name: "get_dataset_details",
  domain: "datasets",
  summary:
    "Show a dataset's metadata by id under `dataset` (state, extension, name), beside the "+
    "`dataset_id` asked for, with an optional content preview. " +
    "The preview is Galaxy's own text peek -- up to about 1 MB of text read from the start of the " +
    "dataset, never the dataset itself -- sliced to previewLines lines, and only for a dataset in " +
    "the 'ok' state. preview.lines is null for a datatype Galaxy has no text preview for; " +
    "preview.truncated means the line slice cut the text Galaxy sent; and " +
    "preview.content_truncated_by_galaxy is Galaxy's own flag, set from the stored byte size " +
    "while the read counts decoded characters -- read it as what Galaxy said, not as a " +
    "statement about how much of the dataset this is. With offset, the preview is up to " +
    "previewLines whole lines read from that byte of the dataset itself, as many as fit in the " +
    "result, and " +
    "preview.next_offset is the offset for the next lines, null at the end. preview.line_cut means " +
    "the one line returned was longer than a read and was cut; the rest of it starts at next_offset. " +
    "preview.invalid_utf8_replaced means bytes that are not UTF-8 are shown as U+FFFD.",
  input,
  run,
  project: (d) => ({
    // server.py, get_dataset_details: the dataset's own name through dict.get, so a
    // record with no name is named by the id that was asked for. The state is in
    // `data` and this line does not repeat it.
    message: detailsMessage(d),
  }),
  // server.py, get_dataset_details: a 404 says what to check, and the collection the id
  // turned out to name is refused at the throw site, because that answer needs a request.
  failure: {
    shape: "bioblend-get",
    action: "Get dataset details",
    context: (i) => ({ dataset_id: i.datasetId }),
    sentence: (_text, status, i) =>
      status === 404
        ? `Dataset ID '${i.datasetId}' not found. ` +
          "Make sure the dataset exists and you have permission to view it."
        : undefined,
  },
};

register(getDatasetDetailsOp as AnyOperation);

export const getDatasetDetails = (i: In, ctx: GalaxyContext) =>
  runOperation(getDatasetDetailsOp, i as InputOf<typeof input>, ctx);
