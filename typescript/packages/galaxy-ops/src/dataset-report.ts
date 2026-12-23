/**
 * A dataset's bytes as text and pictures a model can read: the work behind read_dataset_report.
 *
 * Nothing here reaches Galaxy. The Python server does the same in dataset_report.py, and the
 * two are held to one envelope by the golden cases, so a sentence or a rule changed here
 * changes there. Lengths and offsets count code points, as Python's do.
 *
 * What a model takes in is text and PNG, JPEG, GIF or WebP pictures, so every format ends as
 * one of those: HTML as its visible text plus a list of its figures, a PDF as one page's text
 * and, on request, that page drawn, a raster image as a picture fitted to IMAGE_BYTES.
 *
 * Node only: PDFium runs as WebAssembly loaded from disk, and gzip comes from node:zlib.
 */
import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import { PDFiumLibrary } from "@hyzyla/pdfium";
import { convertIndexedToRgb, decode as decodePng, encode as encodePng, type DecodedPng } from "fast-png";
import { Parser } from "htmlparser2";
import jpeg from "jpeg-js";
import { GalaxyValidationError } from "./errors";
import { pyStrip } from "./python-str";

export const MAX_DATASET_BYTES = 20_000_000;
export const MAX_CHARS = 50_000;
/**
 * A picture travels base64-encoded in the same tool result as the text, and clients cap a
 * result near 150,000 characters: 75,000 bytes is 100,000 characters of base64.
 */
export const IMAGE_BYTES = 75_000;
/** What a client takes in one tool result, in characters, base64 included. */
export const RESULT_CHARS = 150_000;
/**
 * What a result's JSON may take, as resultSize counts it: the rest is left for the message
 * around it, and the name of the Galaxy that answered when there are several.
 */
export const RESULT_BUDGET = RESULT_CHARS - 2_000;
/** The longest side a model looks at; anything larger is scaled down before it sees it. */
export const IMAGE_EDGE = 1568;
const MAX_FIGURES = 100;
const JPEG_QUALITIES = [85, 70, 55, 40];

/**
 * Formats whose bytes are text even where they are not valid UTF-8 (a table written in
 * Latin-1, say), so they are read with replacement characters instead of refused.
 */
const LENIENT_TEXT = new Set(["txt", "tabular", "csv", "tsv"]);
const IMAGE_FORMATS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "tif", "tiff"]);

const words = (s: string) => new Set(s.split(" "));
const VOID = words("area base br col embed hr img input link meta param source track wbr");
const HIDDEN = words("head script style noscript iframe object embed form template svg math canvas audio video");
const BLOCKS = words(
  "div p section article header footer h1 h2 h3 h4 h5 h6 ul ol li dl dt dd blockquote pre table caption tr br hr",
);
/** Elements whose text a browser shows with its whitespace as it is. */
const PREFORMATTED = words("pre textarea");
const DATA_IMAGE = /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/=\s]+)$/i;
/**
 * The control bytes text has: tab, newline, form feed, carriage return, and the escape that
 * starts a terminal colour code in a tool's log.
 */
const TEXT_CONTROLS = new Set([9, 10, 12, 13, 27]);
/**
 * A terminal escape sequence (a CSI one such as a colour, or a two-character one), which says
 * how to show text and is not text itself.
 */
const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|[0-~])/g;
/** HTML's whitespace, which a browser shows as one space wherever it runs. */
const SPACE = /[ \t\n\r\f]+/g;

export const USE_DETAILS = "use get_dataset_details for Galaxy's summary of it";
const BINARY = `This dataset is binary, not text, a PDF or an image; ${USE_DETAILS}.`;
const NOT_UTF8 = `This dataset is not UTF-8 text; ${USE_DETAILS}.`;
const NOT_A_PDF = `This dataset could not be opened as a PDF; ${USE_DETAILS}.`;
const UNREADABLE_IMAGE =
  `Only PNG and JPEG images, and GIF or WebP images up to ${IMAGE_BYTES} bytes, can be ` +
  `read; ${USE_DETAILS}.`;
const ONLY_PDF_PAGES = "Only a PDF has pages; leave page at 1.";

const PDF_LAYOUT =
  "PDF text follows the page layout only roughly; look at the page image (include_image) " +
  "for tables, columns and figures.";
const PDF_NO_TEXT = "This page has no text to extract; look at its image (include_image).";
const PICTURE_FITTED =
  `A picture over ${IMAGE_EDGE} pixels a side or ${IMAGE_BYTES} bytes is scaled down and ` +
  "compressed to fit, so its pixels may not be the original ones.";
const IMAGE_NOT_ASKED = "Pass include_image to see the picture.";
const TEXT_HAS_NO_IMAGE = "A text dataset has no image to return.";
const GZIP_CUT = `Only the first ${MAX_DATASET_BYTES} bytes of the decompressed content were read.`;
const REPLACED = "The text is not valid UTF-8; replacement characters may hide some of it.";
const TEXT_CUT =
  `The text stops before max_chars to keep the result within ${RESULT_CHARS} characters; ` +
  "read on from next_offset.";
const HTML_STATIC =
  "Only the HTML's own text is read: scripts, styles, external files and SVG, canvas or " +
  "interactive charts are not.";
const HTML_MERGED = "Tables with merged cells are flattened to tab-separated rows.";
const HTML_FIGURE_CAP = `Only the first ${MAX_FIGURES} figures are listed.`;
const HTML_FIGURES =
  "A figure's label is only its alt text; look at the figure (include_image with its " +
  "image_index) before describing it.";

export interface Picture {
  mimeType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  data: Uint8Array;
}

export interface Figure {
  index: number;
  label: string;
  available: boolean;
}

/** What read_dataset_report answers about a dataset's bytes, beside its id, name and hash. */
export interface ReportWindow {
  kind: "text" | "html" | "pdf" | "image";
  text: string;
  offset: number;
  characters_returned: number;
  total_characters: number;
  next_offset: number | null;
  page: number;
  page_count: number;
  next_page: number | null;
  figures: Figure[];
  image_returned: boolean;
  limitations: string[];
}

/** What a dataset reads as, with the whole of its text, before `window` cuts it. */
export interface ReportRead {
  kind: ReportWindow["kind"];
  text: string;
  page: number;
  page_count: number;
  next_page: number | null;
  figures: Figure[];
  image_returned: boolean;
  limitations: string[];
}

export interface ReportRequest {
  page: number;
  offset: number;
  maxChars: number;
  includeImage: boolean;
  imageIndex: number;
}

/** Refuse a window nobody should ask for, before anything is sent to Galaxy. */
export function checkReportRequest({ page, offset, maxChars, imageIndex }: ReportRequest): void {
  if (page < 1) throw new GalaxyValidationError(`page must be 1 or greater (got ${page})`);
  if (offset < 0) throw new GalaxyValidationError(`offset must be 0 or greater (got ${offset})`);
  if (maxChars < 1 || maxChars > MAX_CHARS) {
    throw new GalaxyValidationError(`max_chars must be between 1 and ${MAX_CHARS} (got ${maxChars})`);
  }
  if (imageIndex < 0) throw new GalaxyValidationError(`image_index must be 0 or greater (got ${imageIndex})`);
}

// -- Code points ---------------------------------------------------------------------------

/** The UTF-16 index `count` code points on from `start`, or the end of the text. */
function advance(text: string, count: number, start = 0): number {
  let index = start;
  for (let seen = 0; seen < count && index < text.length; seen++) {
    const unit = text.charCodeAt(index);
    index += unit >= 0xd800 && unit <= 0xdbff && index + 1 < text.length ? 2 : 1;
  }
  return index;
}

/** How many code points, as Python's len counts a str. */
function codePoints(text: string): number {
  let count = text.length;
  for (let i = 0; i < text.length - 1; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        count--;
        i++;
      }
    }
  }
  return count;
}

// -- Pictures ------------------------------------------------------------------------------

const startsWith = (raw: Uint8Array, prefix: number[], at = 0) => prefix.every((byte, i) => raw[at + i] === byte);
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

/** The picture type these bytes start like, of the four a model takes. */
export function sniff(raw: Uint8Array): Picture["mimeType"] | null {
  if (startsWith(raw, [0x89, ...ascii("PNG\r\n\x1a\n")])) return "image/png";
  if (startsWith(raw, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(raw, ascii("GIF87a")) || startsWith(raw, ascii("GIF89a"))) return "image/gif";
  if (startsWith(raw, ascii("RIFF")) && startsWith(raw, ascii("WEBP"), 8)) return "image/webp";
  return null;
}

/** Whether picture() can send these bytes: PNG or JPEG of any size, small GIF or WebP. */
export function readablePicture(raw: Uint8Array): boolean {
  const kind = sniff(raw);
  return kind === "image/png" || kind === "image/jpeg" || (kind !== null && raw.length <= IMAGE_BYTES);
}

/** Pixels as RGBA, four bytes each. */
interface Rgba {
  width: number;
  height: number;
  data: Uint8Array;
}

/**
 * Any PNG as RGBA: palette images through their palette, 16-bit samples by their high byte,
 * and 1-, 2- and 4-bit grey unpacked from their byte-aligned rows.
 */
function pngPixels(png: DecodedPng): Rgba {
  const { width, height } = png;
  let samples: ArrayLike<number> = png.data;
  let channels = png.channels;
  let depth: number = png.depth;
  if (png.palette) {
    samples = convertIndexedToRgb(png);
    channels = png.palette[0]!.length;
    depth = 8;
  }
  const max = (1 << Math.min(depth, 8)) - 1;
  const rowBytes = Math.ceil((width * channels * depth) / 8);
  const sample = (x: number, y: number, c: number): number => {
    const at = x * channels + c;
    if (depth === 16) return samples[y * width * channels + at]! >> 8;
    if (depth === 8) return samples[y * width * channels + at]!;
    const bit = at * depth;
    const byte = samples[y * rowBytes + (bit >> 3)]!;
    return Math.round((((byte >> (8 - depth - (bit & 7))) & max) * 255) / max);
  };
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const grey = channels < 3;
      data[o] = sample(x, y, 0);
      data[o + 1] = grey ? data[o]! : sample(x, y, 1);
      data[o + 2] = grey ? data[o]! : sample(x, y, 2);
      data[o + 3] = channels === 2 || channels === 4 ? sample(x, y, channels - 1) : 255;
    }
  }
  return { width, height, data };
}

/** An area-averaging shrink, which is all a picture for a model needs. */
function shrink(image: Rgba, width: number, height: number): Rgba {
  const out = new Uint8Array(width * height * 4);
  const xr = image.width / width;
  const yr = image.height / height;
  for (let y = 0; y < height; y++) {
    const y0 = Math.floor(y * yr);
    const y1 = Math.max(y0 + 1, Math.floor((y + 1) * yr));
    for (let x = 0; x < width; x++) {
      const x0 = Math.floor(x * xr);
      const x1 = Math.max(x0 + 1, Math.floor((x + 1) * xr));
      const sums = [0, 0, 0, 0];
      for (let yy = y0; yy < y1; yy++) {
        for (let xx = x0; xx < x1; xx++) {
          const i = (yy * image.width + xx) * 4;
          for (let c = 0; c < 4; c++) sums[c]! += image.data[i + c]!;
        }
      }
      const n = (y1 - y0) * (x1 - x0);
      const o = (y * width + x) * 4;
      for (let c = 0; c < 4; c++) out[o + c] = Math.round(sums[c]! / n);
    }
  }
  return { width, height, data: out };
}

/**
 * At most IMAGE_EDGE pixels a side and IMAGE_BYTES encoded.
 *
 * PNG when it fits, because it keeps text and lines sharp, and in one grey channel when the
 * picture has no colour, as a page of text usually has none; otherwise JPEG at falling quality.
 * When neither fits, the picture is drawn smaller by what the smallest encoding overshot, with a
 * little to spare, so it loses no more resolution than it has to.
 */
function fit(source: Rgba): Picture {
  let grey = true;
  for (let i = 0; i < source.data.length && grey; i += 4) {
    const [r, g, b, a] = [source.data[i], source.data[i + 1], source.data[i + 2], source.data[i + 3]];
    grey = r === g && g === b && a === 255;
  }
  let scale = Math.min(1, IMAGE_EDGE / Math.max(source.width, source.height));
  for (;;) {
    const width = Math.max(1, Math.floor(source.width * scale));
    const height = Math.max(1, Math.floor(source.height * scale));
    const image = width === source.width && height === source.height ? source : shrink(source, width, height);
    const png = grey
      ? encodePng({ width, height, data: image.data.filter((_, i) => i % 4 === 0), channels: 1, depth: 8 })
      : encodePng({ width, height, data: image.data, channels: 4, depth: 8 });
    if (png.length <= IMAGE_BYTES) return { mimeType: "image/png", data: png };
    // JPEG has no transparency, so the picture is laid on white first.
    const flat = new Uint8Array(image.data.length);
    for (let i = 0; i < flat.length; i += 4) {
      const alpha = image.data[i + 3]! / 255;
      for (let c = 0; c < 3; c++) flat[i + c] = Math.round(image.data[i + c]! * alpha + 255 * (1 - alpha));
      flat[i + 3] = 255;
    }
    let smallest = Infinity;
    for (const quality of JPEG_QUALITIES) {
      const encoded = jpeg.encode({ width, height, data: flat }, quality).data;
      if (encoded.length <= IMAGE_BYTES) return { mimeType: "image/jpeg", data: new Uint8Array(encoded) };
      smallest = encoded.length;
    }
    // The bytes go with the number of pixels, so the sides shrink by the square root.
    scale *= Math.min(0.95, Math.sqrt(IMAGE_BYTES / smallest));
  }
}

/**
 * The picture to send for bytes readablePicture accepts.
 *
 * GIF and WebP go as they are, because nothing here decodes them; PNG and JPEG are fitted.
 */
function picture(raw: Uint8Array): Picture {
  const kind = sniff(raw)!;
  if (kind === "image/gif" || kind === "image/webp") return { mimeType: kind, data: raw };
  if (kind === "image/png") return fit(pngPixels(decodePng(raw)));
  const decoded = jpeg.decode(raw, { useTArray: true, formatAsRGBA: true });
  return fit({ width: decoded.width, height: decoded.height, data: decoded.data });
}

// -- HTML ----------------------------------------------------------------------------------

/** An embedded figure's bytes, when src is a data: URI of a picture readablePicture takes. */
function dataImage(src: string): Uint8Array | null {
  const match = DATA_IMAGE.exec(src);
  if (!match) return null;
  const encoded = match[2]!.replace(/\s/g, "");
  // Python's b64decode(validate=True) refuses what Buffer would quietly skip. One character
  // class and no groups, so a figure of several megabytes is checked without backtracking.
  if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return null;
  const raw = new Uint8Array(Buffer.from(encoded, "base64"));
  return sniff(raw) === `image/${match[1]!.toLowerCase()}` && readablePicture(raw) ? raw : null;
}

/** Spaces run together, none beside a tab or a line break, and at most one blank line. */
const fold = (text: string) =>
  text
    .replace(/ {2,}/g, " ")
    .replace(/ *([\t\n]) */g, "$1")
    .replace(/\n{3,}/g, "\n\n");

/** An HTML report's visible text, with block breaks, headings and table cells kept. */
function readHtml(html: string) {
  // [tag, hidden] for every open element: text inside a hidden one is not read.
  const stack: [string, boolean][] = [];
  // Text inside a PREFORMATTED element is kept as it is, so it goes in as an object.
  const parts: (string | { preformatted: string })[] = [];
  // Whether the last thing read was a PREFORMATTED start tag, whose line break right after it
  // HTML drops.
  let preformattedStart = false;
  const figures: Figure[] = [];
  const sources = new Map<number, Uint8Array>();
  let figureCount = 0;
  let mergedCells = false;
  // Cells started in the current row, so each but the first is set off by a tab.
  let cells = 0;
  const shown = () => stack.length === 0 || !stack[stack.length - 1]![1];
  const inCell = () => stack.some(([tag]) => tag === "td" || tag === "th");
  const parser = new Parser(
    {
      onopentag(tag, attributes) {
        preformattedStart = PREFORMATTED.has(tag);
        const hidden = !shown() || HIDDEN.has(tag) || "hidden" in attributes;
        // A block inside a table cell is only a space, so its row stays on one line.
        const withinCell = inCell();
        if (!VOID.has(tag)) stack.push([tag, hidden]);
        if (hidden) return;
        if (BLOCKS.has(tag)) parts.push(withinCell ? " " : "\n");
        if (tag === "tr") cells = 0;
        if (/^h[1-6]$/.test(tag)) parts.push("#".repeat(Number(tag[1])) + " ");
        if (tag === "li") parts.push("- ");
        if (tag === "td" || tag === "th") {
          if (cells > 0) parts.push("\t");
          cells++;
          mergedCells ||= ["colspan", "rowspan"].some((key) => (attributes[key] ?? "1") !== "1");
        }
        if (tag === "img") {
          const index = figureCount++;
          if (index >= MAX_FIGURES) return;
          const alt = pyStrip((attributes.alt || "Figure").replace(SPACE, " "));
          const label = alt.slice(0, advance(alt, 500));
          parts.push(` [Figure ${index}: ${label}] `);
          const source = dataImage(attributes.src || "");
          if (source) sources.set(index, source);
          figures.push({ index, label, available: source !== null });
        }
      },
      // A void element and an end tag the parser supplies itself are not in the markup, so
      // they close nothing that was read and add no break.
      onclosetag(tag, implied) {
        if (VOID.has(tag)) return;
        preformattedStart = false;
        // Rows are set apart by their start tags alone, so a table has no blank lines in it.
        const breaks = !implied && shown() && BLOCKS.has(tag) && tag !== "tr";
        for (let i = stack.length - 1; i >= 0; i--) {
          if (stack[i]![0] === tag) {
            stack.length = i;
            break;
          }
        }
        if (breaks) parts.push(inCell() ? " " : "\n");
      },
      ontext(text) {
        const start = preformattedStart;
        preformattedStart = false;
        if (!shown()) return;
        if (stack.some(([tag]) => PREFORMATTED.has(tag))) {
          parts.push({ preformatted: start && text.startsWith("\n") ? text.slice(1) : text });
        } else parts.push(text.replace(SPACE, " "));
      },
    },
    { decodeEntities: true },
  );
  parser.end(html);
  // One line per block and per table row, cells split by tabs; preformatted text as it is.
  let text = "";
  let loose = "";
  for (const part of parts) {
    if (typeof part === "string") loose += part;
    else {
      text += fold(loose) + part.preformatted;
      loose = "";
    }
  }
  return { text: pyStrip(text + fold(loose)), figures, sources, figureCount, mergedCells };
}

// -- PDF -----------------------------------------------------------------------------------

let pdfiumLibrary: Promise<PDFiumLibrary> | undefined;

/** One page's text, the page count, and the page drawn when asked for. */
async function readPdf(raw: Uint8Array, page: number, includeImage: boolean) {
  pdfiumLibrary ??= PDFiumLibrary.init();
  const library = await pdfiumLibrary;
  const document = await library.loadDocument(raw).catch(() => {
    throw new GalaxyValidationError(NOT_A_PDF);
  });
  try {
    const pageCount = document.getPageCount();
    if (page > pageCount) {
      throw new GalaxyValidationError(`page ${page} is past the end: this PDF has ${pageCount} pages.`);
    }
    const sheet = document.getPage(page - 1);
    const text = sheet.getText();
    let shown: Picture | null = null;
    if (includeImage) {
      const { originalWidth, originalHeight } = sheet.getOriginalSize();
      const scale = IMAGE_EDGE / Math.max(Math.floor(originalWidth), Math.floor(originalHeight));
      const drawn = await sheet.render({ scale, render: "bitmap" });
      shown = fit({ width: drawn.width, height: drawn.height, data: drawn.data });
    }
    return { text: pyStrip(text.replaceAll("\r\n", "\n")), pageCount, shown };
  } finally {
    document.destroy();
  }
}

// -- Text ----------------------------------------------------------------------------------

/** `data` without a UTF-8 character its end cuts short. */
function wholeCharacters(data: Uint8Array): Uint8Array {
  let start = data.length;
  // A character is at most four bytes: a lead byte and up to three continuation bytes.
  while (start > 0 && data.length - start < 4 && (data[start - 1]! & 0xc0) === 0x80) start--;
  if (start === 0) return data;
  const lead = data[start - 1]!;
  const needs = lead >> 5 === 0b110 ? 2 : lead >> 4 === 0b1110 ? 3 : lead >> 3 === 0b11110 ? 4 : 1;
  return data.length - (start - 1) < needs ? data.subarray(0, start - 1) : data;
}

/**
 * The decompressed bytes, at most MAX_DATASET_BYTES, and whether there were more.
 *
 * A cut that falls inside a UTF-8 character leaves that character out, so the text before it
 * still decodes.
 */
async function gunzip(raw: Uint8Array): Promise<{ bytes: Uint8Array; cut: boolean }> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of Readable.from([raw]).pipe(createGunzip())) {
    chunks.push(chunk as Buffer);
    size += (chunk as Buffer).length;
    if (size > MAX_DATASET_BYTES) break;
  }
  const data = Buffer.concat(chunks);
  if (size <= MAX_DATASET_BYTES) return { bytes: data, cut: false };
  return { bytes: wholeCharacters(data.subarray(0, MAX_DATASET_BYTES)), cut: true };
}

/** Whether these bytes hold a control character no text has: a sign of a binary format. */
function looksBinary(raw: Uint8Array): boolean {
  const end = Math.min(raw.length, 65536);
  for (let i = 0; i < end; i++) {
    const byte = raw[i]!;
    if (byte < 32 && !TEXT_CONTROLS.has(byte)) return true;
  }
  return false;
}

/**
 * What these bytes read as, the whole text with it, and the picture to send, if any. `window`
 * then takes the part of the text one result carries.
 *
 * `extension` is Galaxy's. `isHtml` says whether that datatype is HTML; it is asked only of
 * text, since it may cost a request. Throws GalaxyValidationError with the whole sentence when
 * the bytes cannot be read or the window asked for is not there.
 */
export async function readReport(
  raw: Uint8Array,
  extension: string,
  { page, offset, includeImage, imageIndex }: ReportRequest,
  isHtml: () => Promise<boolean>,
): Promise<{ report: ReportRead; picture: Picture | null }> {
  const limitations: string[] = [];
  let figures: Figure[] = [];
  let shown: Picture | null = null;
  let pageCount = 1;
  let kind: ReportWindow["kind"];
  let text: string;
  if (extension === "pdf" || startsWith(raw, ascii("%PDF-"))) {
    kind = "pdf";
    const read = await readPdf(raw, page, includeImage);
    ({ text, pageCount, shown } = read);
    limitations.push(PDF_LAYOUT);
    if (!text) limitations.push(PDF_NO_TEXT);
  } else if (page !== 1) {
    throw new GalaxyValidationError(ONLY_PDF_PAGES);
  } else if (IMAGE_FORMATS.has(extension) || sniff(raw) !== null) {
    if (!readablePicture(raw)) throw new GalaxyValidationError(UNREADABLE_IMAGE);
    kind = "image";
    text = "";
    if (includeImage) {
      shown = picture(raw);
      limitations.push(PICTURE_FITTED);
    } else limitations.push(IMAGE_NOT_ASKED);
  } else {
    let bytes = raw;
    if (startsWith(raw, [0x1f, 0x8b])) {
      const unzipped = await gunzip(raw);
      bytes = unzipped.bytes;
      if (unzipped.cut) limitations.push(GZIP_CUT);
    }
    if (looksBinary(bytes)) throw new GalaxyValidationError(BINARY);
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      if (!LENIENT_TEXT.has(extension)) throw new GalaxyValidationError(NOT_UTF8);
      text = new TextDecoder("utf-8").decode(bytes);
      limitations.push(REPLACED);
    }
    text = text.replace(ANSI, "");
    if (await isHtml()) {
      kind = "html";
      const html = readHtml(text);
      text = html.text;
      figures = html.figures;
      limitations.push(HTML_STATIC);
      if (html.mergedCells) limitations.push(HTML_MERGED);
      if (html.figureCount > MAX_FIGURES) limitations.push(HTML_FIGURE_CAP);
      if (figures.length > 0) limitations.push(HTML_FIGURES);
      if (includeImage) {
        const source = html.sources.get(imageIndex);
        if (source === undefined) {
          limitations.push(`Figure ${imageIndex} cannot be returned: only a figure listed as available can.`);
        } else {
          shown = picture(source);
          limitations.push(PICTURE_FITTED);
        }
      }
    } else {
      kind = "text";
      if (includeImage) limitations.push(TEXT_HAS_NO_IMAGE);
    }
  }

  if (offset > codePoints(text)) {
    throw new GalaxyValidationError(
      `offset ${offset} is past the end of the text, which has ${codePoints(text)} characters.`,
    );
  }
  return {
    report: {
      kind,
      text,
      page,
      page_count: pageCount,
      next_page: page < pageCount ? page + 1 : null,
      figures,
      image_returned: shown !== null,
      limitations,
    },
    picture: shown,
  };
}

/**
 * How many characters a client counts in the result this envelope goes out in.
 *
 * The result is the MCP server's (toolResult in galaxy-mcp): the envelope's JSON as a text
 * block, then the picture as an image block. JSON.stringify's length is in UTF-16 code units,
 * as a client written in JavaScript counts a string. The picture's base64 is counted by its
 * length, which is all of it: base64 has nothing JSON escapes.
 */
export function resultSize(envelopeJson: string, picture: Picture | null): number {
  const content: object[] = [{ type: "text", text: envelopeJson }];
  if (picture) content.push({ type: "image", data: "", mimeType: picture.mimeType });
  const base64 = picture ? Math.ceil(picture.data.length / 3) * 4 : 0;
  return JSON.stringify({ content, isError: false }).length + base64;
}

/**
 * The data to send: report's text from offset, as much of maxChars as fits.
 *
 * `size` measures the whole result carrying the data, and the text is the longest that keeps
 * it within RESULT_BUDGET, found by halving, since what a character costs depends on the
 * character. At least one character comes back while any is left, so next_offset always moves
 * on; figures are dropped from the end of the list only when even that one would not fit.
 */
export function window(
  report: ReportRead,
  offset: number,
  maxChars: number,
  size: (data: ReportWindow) => number,
): ReportWindow {
  const { text, figures } = report;
  const total = codePoints(text);
  const start = advance(text, offset);
  const data = (count: number, listed: number): ReportWindow => {
    const excerpt = text.slice(start, advance(text, count, start));
    const returned = codePoints(excerpt);
    const end = offset + returned;
    const limitations = [...report.limitations];
    if (end < total && count < maxChars) limitations.push(TEXT_CUT);
    if (listed < figures.length) {
      limitations.push(`Only the first ${listed} figures are listed, to keep the result within its size limit.`);
    }
    return {
      kind: report.kind,
      text: excerpt,
      offset,
      characters_returned: returned,
      total_characters: total,
      next_offset: end < total ? end : null,
      page: report.page,
      page_count: report.page_count,
      next_page: report.next_page,
      figures: figures.slice(0, listed),
      image_returned: report.image_returned,
      limitations,
    };
  };
  const fits = (count: number, listed: number) => size(data(count, listed)) <= RESULT_BUDGET;

  const least = Math.min(1, total - offset);
  let listed = figures.length;
  while (listed > 0 && !fits(least, listed)) listed--;
  if (fits(maxChars, listed)) return data(maxChars, listed);
  // least fits, or nothing does; maxChars does not.
  let low = least;
  let high = maxChars;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (fits(middle, listed)) low = middle;
    else high = middle;
  }
  return data(low, listed);
}
