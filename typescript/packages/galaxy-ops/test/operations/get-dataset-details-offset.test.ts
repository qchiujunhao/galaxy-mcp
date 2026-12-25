/**
 * get_dataset_details with offset: a byte range of /display, cut to whole lines. The cases are
 * Python's (`python/tests/test_dataset_preview_offset.py`), through the real client, so the
 * range request and openapi-fetch's handling of a 206 are what is tested.
 */
import { describe, expect, it } from "vitest";
import { createGalaxyContext } from "../../src/context";
import {
  getDatasetDetails,
  PREVIEW_OFFSET_BUDGET,
  type DatasetPreview,
} from "../../src/operations/get-dataset-details";

const BASE = "https://g.example";
const encode = (s: string) => new TextEncoder().encode(s);
const TWELVE = encode(Array.from({ length: 12 }, (_, n) => `line${n + 1}\n`).join(""));

type Display = { status: number; body: Uint8Array | string; contentRange?: string };

/** Galaxy holding one ok dataset of `size` bytes, and what its /display answers. */
function galaxy(size: number, display?: Display) {
  const sent: Request[] = [];
  const ctx = createGalaxyContext({
    baseUrl: BASE,
    apiKey: "K",
    fetchImpl: (async (req: Request) => {
      sent.push(req);
      const path = new URL(req.url).pathname;
      if (path === "/api/datasets/d1") {
        return Response.json({ id: "d1", name: "big.txt", state: "ok", file_size: size });
      }
      if (path === "/api/datasets/d1/display" && display) {
        return new Response(display.body, {
          status: display.status,
          headers: display.contentRange ? { "content-range": display.contentRange } : {},
        });
      }
      throw new Error(`unexpected ${req.url}`);
    }) as unknown as typeof fetch,
  });
  return { ctx, sent };
}

/** What Galaxy answers a range from offset: the bytes asked for, up to the end of the file. */
const ranged = (content: Uint8Array, offset: number, size: number): Display => ({
  status: 206,
  body: content,
  contentRange: `bytes ${offset}-${offset + content.length - 1}/${size}`,
});

const previewOf = (out: unknown) => (out as { preview: DatasetPreview }).preview;

describe("get_dataset_details with offset", () => {
  it("reads whole lines from the offset", async () => {
    const { ctx, sent } = galaxy(TWELVE.length, ranged(TWELVE.subarray(6), 6, TWELVE.length));
    const out = await getDatasetDetails({ datasetId: "d1", previewLines: 3, offset: 6 }, ctx);
    // The range ends at the last byte: Galaxy before 26.1.2 refuses one that runs past it.
    expect(sent[1]!.headers.get("range")).toBe(`bytes=6-${TWELVE.length - 1}`);
    expect(sent[1]!.headers.get("accept-encoding")).toBe("identity");
    expect(sent[1]!.headers.get("x-api-key")).toBe("K");
    expect(previewOf(out)).toEqual({ lines: "line2\nline3\nline4", preview_lines: 3, next_offset: 24, line_cut: false });
  });

  it("gives no next_offset for the last lines", async () => {
    const { ctx } = galaxy(13, ranged(encode("line11\nline12"), 0, 13));
    const out = await getDatasetDetails({ datasetId: "d1", previewLines: 10, offset: 0 }, ctx);
    expect(previewOf(out)).toEqual({ lines: "line11\nline12", preview_lines: 2, next_offset: null, line_cut: false });
  });

  it("takes where the file ends from the reply, not the record", async () => {
    // The record says 100 bytes; the file is 13, and Galaxy cuts the range to it.
    const { ctx } = galaxy(100, ranged(encode("line11\nline12"), 0, 13));
    const out = await getDatasetDetails({ datasetId: "d1", offset: 0 }, ctx);
    expect(previewOf(out)).toEqual({ lines: "line11\nline12", preview_lines: 2, next_offset: null, line_cut: false });
  });

  it("leaves lines past the budget for the next read", async () => {
    // 100 bytes a row, 102 in the JSON result: the tab and the newline are two each there.
    const row = `000000\t${"x".repeat(92)}\n`;
    const content = encode(row.repeat(1000));
    const { ctx, sent } = galaxy(
      content.length,
      ranged(content.subarray(0, PREVIEW_OFFSET_BUDGET + 1), 0, content.length),
    );
    const preview = previewOf(await getDatasetDetails({ datasetId: "d1", previewLines: 5000, offset: 0 }, ctx));
    expect(sent[1]!.headers.get("range")).toBe(`bytes=0-${PREVIEW_OFFSET_BUDGET}`);
    const whole = Math.floor(PREVIEW_OFFSET_BUDGET / 102);
    expect(preview.preview_lines).toBe(whole);
    expect(preview.line_cut).toBe(false);
    expect(preview.next_offset).toBe(whole * row.length);
    expect(preview.lines).toBe(Array(whole).fill(`000000\t${"x".repeat(92)}`).join("\n"));
  });

  it("counts a control character as its JSON escape", async () => {
    // A NUL is six characters in the result (\u0000), so a line of them fills the budget six
    // times sooner than a line of letters.
    const content = encode(`${"\0".repeat(10_000)}\n${"y".repeat(10)}`);
    const { ctx } = galaxy(content.length, ranged(content, 0, content.length));
    const preview = previewOf(await getDatasetDetails({ datasetId: "d1", offset: 0 }, ctx));
    expect(preview.lines).toBe("\0".repeat(Math.floor(PREVIEW_OFFSET_BUDGET / 6)));
    expect(preview.next_offset).toBe(Math.floor(PREVIEW_OFFSET_BUDGET / 6));
  });

  it("cuts a line over the budget on a character", async () => {
    // "a" then two-byte characters: the budget ends inside one, which is left out.
    const content = encode(`a${"é".repeat(PREVIEW_OFFSET_BUDGET)}`);
    const { ctx } = galaxy(content.length, ranged(content.subarray(0, PREVIEW_OFFSET_BUDGET + 1), 0, content.length));
    const preview = previewOf(await getDatasetDetails({ datasetId: "d1", offset: 0 }, ctx));
    expect(preview.preview_lines).toBe(1);
    expect(preview.line_cut).toBe(true);
    expect(preview.next_offset).toBe(PREVIEW_OFFSET_BUDGET - 1);
    expect(preview.lines).toBe(`a${"é".repeat(PREVIEW_OFFSET_BUDGET / 2 - 1)}`);
  });

  it.each([
    [156, 156],
    [0, 0],
  ])("sends nothing for an offset at or past the end (%i bytes, offset %i)", async (size, offset) => {
    const { ctx, sent } = galaxy(size);
    const out = await getDatasetDetails({ datasetId: "d1", offset }, ctx);
    expect(previewOf(out)).toEqual({
      lines: null,
      error: `Preview unavailable: offset ${offset} is at or past the end of the dataset (${size} bytes)`,
    });
    expect(sent).toHaveLength(1);
  });

  it("makes a read that moves nowhere an error", async () => {
    // A next_offset equal to the offset would send a caller round in a loop.
    const { ctx } = galaxy(5000, { status: 206, body: new Uint8Array([]), contentRange: "bytes 0-2/5000" });
    const out = await getDatasetDetails({ datasetId: "d1", offset: 0 }, ctx);
    expect(previewOf(out)).toEqual({ lines: null, error: "Preview unavailable: nothing could be read from offset 0" });
  });

  it("does not return bytes that are not UTF-8", async () => {
    const { ctx } = galaxy(5000, ranged(new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x0a]), 0, 5000));
    const out = await getDatasetDetails({ datasetId: "d1", offset: 0 }, ctx);
    expect(previewOf(out)).toEqual({
      lines: null,
      error:
        "Preview unavailable: the bytes from offset 0 are not UTF-8 text; " +
        "offset reads uncompressed text datasets only",
    });
  });

  it("does not read a reply that ignored the range", async () => {
    const { ctx } = galaxy(TWELVE.length, { status: 200, body: TWELVE });
    const out = await getDatasetDetails({ datasetId: "d1", offset: 0 }, ctx);
    expect(previewOf(out).error).toBe("Preview unavailable: Galaxy answered the range request with HTTP 200");
  });

  it.each([
    [{ offset: -1 }, "offset must be 0 or greater (got -1)"],
    [{ offset: 0, previewLines: 0 }, "preview_lines must be at least 1 when offset is given (got 0)"],
  ])("refuses %o before anything is sent", async (args, refusal) => {
    const { ctx, sent } = galaxy(TWELVE.length);
    await expect(getDatasetDetails({ datasetId: "d1", ...args }, ctx)).rejects.toThrow(refusal);
    expect(sent).toHaveLength(0);
  });
});
