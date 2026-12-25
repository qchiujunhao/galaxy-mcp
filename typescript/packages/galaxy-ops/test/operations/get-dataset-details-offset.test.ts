/**
 * get_dataset_details with offset: a byte range of /display, cut to whole lines. The cases are
 * Python's (`python/tests/test_dataset_preview_offset.py`), through the real client, so the
 * range request and openapi-fetch's handling of a 206 and a 416 are what is tested.
 */
import { describe, expect, it } from "vitest";
import { createGalaxyContext } from "../../src/context";
import {
  getDatasetDetails,
  PREVIEW_WINDOW_BYTES,
  type DatasetPreview,
} from "../../src/operations/get-dataset-details";

const BASE = "https://g.example";
const encode = (s: string) => new TextEncoder().encode(s);
const TWELVE = encode(Array.from({ length: 12 }, (_, n) => `line${n + 1}\n`).join(""));

type Display = { status: number; body: Uint8Array | string; contentRange?: string };

/** Galaxy for one dataset: its record, and what /display answers. */
function galaxy(display: Display) {
  const sent: Request[] = [];
  const ctx = createGalaxyContext({
    baseUrl: BASE,
    apiKey: "K",
    fetchImpl: (async (req: Request) => {
      sent.push(req);
      const path = new URL(req.url).pathname;
      if (path === "/api/datasets/d1") {
        return Response.json({ id: "d1", name: "big.txt", state: "ok" });
      }
      if (path === "/api/datasets/d1/display") {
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

/** What Galaxy answers a range from offset: the bytes up to the end of the file. */
const ranged = (content: Uint8Array, offset: number, size: number): Display => ({
  status: 206,
  body: content,
  contentRange: `bytes ${offset}-${offset + content.length - 1}/${size}`,
});

const previewOf = (out: unknown) => (out as { preview: DatasetPreview }).preview;

describe("get_dataset_details with offset", () => {
  it("reads whole lines from the offset", async () => {
    const { ctx, sent } = galaxy(ranged(TWELVE.subarray(6), 6, TWELVE.length));
    const out = await getDatasetDetails({ datasetId: "d1", previewLines: 3, offset: 6 }, ctx);
    expect(sent[1]!.headers.get("range")).toBe(`bytes=6-${6 + PREVIEW_WINDOW_BYTES}`);
    expect(sent[1]!.headers.get("accept-encoding")).toBe("identity");
    expect(sent[1]!.headers.get("x-api-key")).toBe("K");
    expect(previewOf(out)).toEqual({ lines: "line2\nline3\nline4", preview_lines: 3, next_offset: 24 });
  });

  it("gives no next_offset for the last lines", async () => {
    const { ctx } = galaxy(ranged(encode("line11\nline12"), 0, 13));
    const out = await getDatasetDetails({ datasetId: "d1", previewLines: 10, offset: 0 }, ctx);
    expect(previewOf(out)).toEqual({ lines: "line11\nline12", preview_lines: 2, next_offset: null });
  });

  it("leaves a line cut by the window for the next read", async () => {
    const row = `${"x".repeat(99)}\n`;
    const content = encode(row.repeat(1000));
    const { ctx } = galaxy(ranged(content.subarray(0, PREVIEW_WINDOW_BYTES + 1), 0, content.length));
    const preview = previewOf(await getDatasetDetails({ datasetId: "d1", previewLines: 5000, offset: 0 }, ctx));
    const whole = Math.floor(PREVIEW_WINDOW_BYTES / row.length);
    expect(preview.preview_lines).toBe(whole);
    expect(preview.next_offset).toBe(whole * row.length);
    expect(preview.lines).toBe(Array(whole).fill("x".repeat(99)).join("\n"));
  });

  it("cuts a line longer than the window on a character", async () => {
    // "a" then two-byte characters: the window ends inside one, which is left out.
    const content = encode(`a${"é".repeat(PREVIEW_WINDOW_BYTES)}`);
    const { ctx } = galaxy(ranged(content.subarray(0, PREVIEW_WINDOW_BYTES + 1), 0, content.length));
    const preview = previewOf(await getDatasetDetails({ datasetId: "d1", offset: 0 }, ctx));
    expect(preview.preview_lines).toBe(1);
    expect(preview.next_offset).toBe(PREVIEW_WINDOW_BYTES - 1);
    expect(preview.lines).toBe(`a${"é".repeat(PREVIEW_WINDOW_BYTES / 2 - 1)}`);
  });

  it("says how big the dataset is for an offset past the end", async () => {
    const { ctx } = galaxy({ status: 416, body: "<html/>", contentRange: "bytes */156" });
    const out = await getDatasetDetails({ datasetId: "d1", offset: 156 }, ctx);
    expect(previewOf(out)).toEqual({
      lines: null,
      error: "Preview unavailable: offset 156 is at or past the end of the dataset (156 bytes)",
    });
  });

  it("does not return bytes that are not UTF-8", async () => {
    const { ctx } = galaxy(ranged(new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x0a]), 0, 5000));
    const out = await getDatasetDetails({ datasetId: "d1", offset: 0 }, ctx);
    expect(previewOf(out)).toEqual({
      lines: null,
      error:
        "Preview unavailable: the bytes from offset 0 are not UTF-8 text; " +
        "offset reads uncompressed text datasets only",
    });
  });

  it("does not read a reply that ignored the range", async () => {
    const { ctx } = galaxy({ status: 200, body: TWELVE });
    const out = await getDatasetDetails({ datasetId: "d1", offset: 0 }, ctx);
    expect(previewOf(out).error).toBe("Preview unavailable: Galaxy answered the range request with HTTP 200");
  });

  it.each([
    [{ offset: -1 }, "offset must be 0 or greater (got -1)"],
    [{ offset: 0, previewLines: 0 }, "preview_lines must be at least 1 when offset is given (got 0)"],
  ])("refuses %o before anything is sent", async (args, refusal) => {
    const { ctx, sent } = galaxy(ranged(TWELVE, 0, TWELVE.length));
    await expect(getDatasetDetails({ datasetId: "d1", ...args }, ctx)).rejects.toThrow(refusal);
    expect(sent).toHaveLength(0);
  });
});
