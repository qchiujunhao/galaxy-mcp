/**
 * get_dataset_details with offset: a byte range of /display, cut to whole lines. The cases are
 * Python's (`python/tests/test_dataset_preview_offset.py`), through the real client, so the
 * range request and openapi-fetch's handling of a 206 are what is tested.
 */
import { describe, expect, it } from "vitest";
import { createGalaxyContext } from "../../src/context";
import { getDatasetDetails, getDatasetDetailsOp, type DatasetPreview } from "../../src/operations/get-dataset-details";
import { OUTPUT_BUDGET_BYTES } from "../../src/operations/pagination";
import { runWithEnvelope } from "../../src/operations/registry";

const BASE = "https://g.example";
const encode = (s: string) => new TextEncoder().encode(s);
const TWELVE = encode(Array.from({ length: 12 }, (_, n) => `line${n + 1}\n`).join(""));

/** /display as a fixed reply, or as a file whose asked-for range is served the way Galaxy does. */
type Display = { status: number; body: Uint8Array | string; contentRange?: string } | { file: Uint8Array };

/** Galaxy holding one ok dataset whose record says `size` bytes, and what its /display answers. */
function galaxy(size: number, display?: Display, extra: Record<string, unknown> = {}) {
  const sent: Request[] = [];
  const ctx = createGalaxyContext({
    baseUrl: BASE,
    apiKey: "K",
    fetchImpl: (async (req: Request) => {
      sent.push(req);
      const path = new URL(req.url).pathname;
      if (path === "/api/datasets/d1") {
        return Response.json({ id: "d1", name: "big.txt", state: "ok", file_size: size, ...extra });
      }
      if (path === "/api/datasets/d1/display" && display) {
        if ("file" in display) {
          const [first, last] = req.headers.get("range")!.replace("bytes=", "").split("-").map(Number);
          const part = display.file.subarray(first!, last! + 1);
          return new Response(part, {
            status: 206,
            headers: { "content-range": `bytes ${first}-${first! + part.length - 1}/${display.file.length}` },
          });
        }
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

/** How many bytes past offset the read asked for, which is its budget for the text. */
const budgetAsked = (sent: Request[], offset: number) =>
  Number(sent[1]!.headers.get("range")!.split("-").pop()) - offset;

const previewOf = (out: unknown) => (out as { preview: DatasetPreview }).preview;

/** The bytes the MCP text block carries for this call's result. */
async function resultBytes(ctx: ReturnType<typeof galaxy>["ctx"], input: Record<string, unknown>) {
  const out = await runWithEnvelope(getDatasetDetailsOp as never, input as never, ctx);
  return encode(JSON.stringify(out)).length;
}

describe("get_dataset_details with offset", () => {
  it("reads whole lines from the offset", async () => {
    const { ctx, sent } = galaxy(TWELVE.length, { file: TWELVE });
    const out = await getDatasetDetails({ datasetId: "d1", previewLines: 3, offset: 6 }, ctx);
    // The range ends at the last byte: Galaxy before 26.1.2 refuses one that runs past it.
    expect(sent[1]!.headers.get("range")).toBe(`bytes=6-${TWELVE.length - 1}`);
    expect(sent[1]!.headers.get("accept-encoding")).toBe("identity");
    expect(sent[1]!.headers.get("x-api-key")).toBe("K");
    expect(previewOf(out)).toEqual({ lines: "line2\nline3\nline4", preview_lines: 3, next_offset: 24, line_cut: false, invalid_utf8_replaced: false });
  });

  it("gives no next_offset for the last lines", async () => {
    const { ctx } = galaxy(13, { file: encode("line11\nline12") });
    const out = await getDatasetDetails({ datasetId: "d1", previewLines: 10, offset: 0 }, ctx);
    expect(previewOf(out)).toEqual({ lines: "line11\nline12", preview_lines: 2, next_offset: null, line_cut: false, invalid_utf8_replaced: false });
  });

  it("takes where the file ends from the reply, not the record", async () => {
    // The record says 100 bytes; the file is 13, and Galaxy cuts the range to it.
    const { ctx } = galaxy(100, { file: encode("line11\nline12") });
    const preview = previewOf(await getDatasetDetails({ datasetId: "d1", offset: 0 }, ctx));
    expect(preview.next_offset).toBeNull();
    expect(preview.lines).toBe("line11\nline12");
  });

  it("leaves lines past the budget for the next read", async () => {
    // 100 bytes a row, 102 in the JSON result: the tab and the newline are two each there.
    const row = `000000\t${"x".repeat(92)}\n`;
    const content = encode(row.repeat(1000));
    const { ctx, sent } = galaxy(content.length, { file: content });
    const input = { datasetId: "d1", previewLines: 5000, offset: 0 };
    const preview = previewOf(await getDatasetDetails(input, ctx));
    const whole = Math.floor(budgetAsked(sent, 0) / 102);
    expect(preview.preview_lines).toBe(whole);
    expect(preview.line_cut).toBe(false);
    expect(preview.next_offset).toBe(whole * row.length);
    expect(preview.lines).toBe(Array(whole).fill(`000000\t${"x".repeat(92)}`).join("\n"));
    expect(await resultBytes(galaxy(content.length, { file: content }).ctx, input)).toBeLessThanOrEqual(
      OUTPUT_BUDGET_BYTES,
    );
  });

  it("leaves less room for the text beside a large record", async () => {
    const content = encode(`${"x".repeat(99)}\n`.repeat(1000));
    const input = { datasetId: "d1", previewLines: 5000, offset: 0 };
    const small = galaxy(content.length, { file: content });
    const smallPreview = previewOf(await getDatasetDetails(input, small.ctx));
    // A VCF's sample names travel in the record, beside the text.
    const names = {
      metadata_sample_names: Array.from({ length: 2500 }, (_, n) => `sample_${String(n).padStart(5, "0")}`),
    };
    const large = galaxy(content.length, { file: content }, names);
    const largePreview = previewOf(await getDatasetDetails(input, large.ctx));
    expect(budgetAsked(large.sent, 0)).toBeLessThan(budgetAsked(small.sent, 0) - 30_000);
    expect(largePreview.preview_lines!).toBeLessThan(smallPreview.preview_lines!);
    expect(await resultBytes(galaxy(content.length, { file: content }, names).ctx, input)).toBeLessThanOrEqual(
      OUTPUT_BUDGET_BYTES,
    );
  });

  it("says when the record fills the result", async () => {
    const { ctx } = galaxy(TWELVE.length, { file: TWELVE }, { metadata_sample_names: Array(600).fill("s".repeat(100)) });
    const out = await getDatasetDetails({ datasetId: "d1", offset: 0 }, ctx);
    expect(previewOf(out)).toEqual({
      lines: null,
      error: "Preview unavailable: the dataset record leaves no room in the result for its content",
    });
  });

  it("counts a control character as its JSON escape", async () => {
    // A control character is six characters in the result (\u0001), so a line of them fills the
    // budget six times sooner than a line of letters.
    const content = encode(`${"\x01".repeat(50_000)}\n${"y".repeat(10)}`);
    const { ctx, sent } = galaxy(content.length, { file: content });
    const preview = previewOf(await getDatasetDetails({ datasetId: "d1", offset: 0 }, ctx));
    const budget = budgetAsked(sent, 0);
    expect(preview.lines).toBe("\x01".repeat(Math.floor(budget / 6)));
    expect(preview.next_offset).toBe(Math.floor(budget / 6));
  });

  it("cuts a line over the budget on a character", async () => {
    // "a" then two-byte characters: the budget ends inside one, which is left out.
    const content = encode(`a${"é".repeat(50_000)}`);
    const { ctx, sent } = galaxy(content.length, { file: content });
    const preview = previewOf(await getDatasetDetails({ datasetId: "d1", offset: 0 }, ctx));
    const budget = budgetAsked(sent, 0);
    // Past ASCII a byte of a cut line counts three, as the U+FFFD it may stand for; the cut then
    // steps back to the start of the character it would split.
    const fit = 1 + Math.floor((budget - 1) / 3);
    const kept = fit % 2 ? fit : fit - 1;
    expect(preview.preview_lines).toBe(1);
    expect(preview.line_cut).toBe(true);
    expect(preview.next_offset).toBe(kept);
    expect(preview.lines).toBe(`a${"é".repeat((kept - 1) / 2)}`);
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

  it("reads a reply shorter than its range to its end", async () => {
    // Ten bytes and no newline, from a file the reply says is 5000 bytes long.
    const { ctx } = galaxy(5000, { status: 206, body: encode("abcdefghij"), contentRange: "bytes 0-9/5000" });
    const out = await getDatasetDetails({ datasetId: "d1", offset: 0 }, ctx);
    expect(previewOf(out)).toEqual({
      lines: "abcdefghij",
      preview_lines: 1,
      next_offset: 10,
      line_cut: true,
      invalid_utf8_replaced: false,
    });
  });

  it.each([[undefined], ["bytes 0-2/*"]])("makes a reply with no size an error (%s)", async (contentRange) => {
    const { ctx } = galaxy(5000, { status: 206, body: encode("abc"), contentRange });
    const out = await getDatasetDetails({ datasetId: "d1", offset: 0 }, ctx);
    expect(previewOf(out)).toEqual({
      lines: null,
      error: "Preview unavailable: Galaxy's range reply does not give the dataset's size in Content-Range",
    });
  });

  it("makes a read that moves nowhere an error", async () => {
    // A next_offset equal to the offset would send a caller round in a loop.
    const { ctx } = galaxy(5000, { status: 206, body: new Uint8Array([]), contentRange: "bytes 0-2/5000" });
    const out = await getDatasetDetails({ datasetId: "d1", offset: 0 }, ctx);
    expect(previewOf(out)).toEqual({ lines: null, error: "Preview unavailable: nothing could be read from offset 0" });
  });

  it("does not return binary data", async () => {
    // A gzip header: compressed data holds NUL bytes, which text does not.
    const file = new Uint8Array(5000).fill(0x78);
    file.set([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x0a]);
    const { ctx } = galaxy(5000, { file });
    const out = await getDatasetDetails({ datasetId: "d1", offset: 0 }, ctx);
    expect(previewOf(out)).toEqual({
      lines: null,
      error:
        "Preview unavailable: the bytes from offset 0 hold a NUL byte: this is binary data, as in a " +
        "compressed or non-text dataset, and offset reads text only",
    });
  });

  it("leaves a page alone when a NUL comes after it", async () => {
    const file = new Uint8Array([...TWELVE, 0, ...encode("tail")]);
    const { ctx } = galaxy(file.length, { file });
    const preview = previewOf(await getDatasetDetails({ datasetId: "d1", previewLines: 3, offset: 0 }, ctx));
    expect(preview.lines).toBe("line1\nline2\nline3");
    expect(preview.next_offset).toBe(18);
  });

  it("replaces a byte that is not UTF-8, and says so", async () => {
    // A Latin-1 letter in a table: shown as U+FFFD, and the page goes on to the next.
    const file = new Uint8Array([...encode("caf"), 0xe9, ...encode("\t1\nbar\t2\nbaz\t3\n")]);
    const { ctx } = galaxy(file.length, { file });
    const out = await getDatasetDetails({ datasetId: "d1", previewLines: 2, offset: 0 }, ctx);
    expect(previewOf(out)).toEqual({
      lines: "caf\ufffd\t1\nbar\t2",
      preview_lines: 2,
      next_offset: 13,
      line_cut: false,
      invalid_utf8_replaced: true,
    });
  });

  it("shows the rest of a character an offset fell inside as replaced", async () => {
    // Offset 2 is the second byte of "é", which is shown as U+FFFD rather than dropped.
    const file = encode("té\ntoo\n");
    const { ctx } = galaxy(file.length, { file });
    const out = await getDatasetDetails({ datasetId: "d1", offset: 2 }, ctx);
    expect(previewOf(out)).toEqual({
      lines: "\ufffd\ntoo",
      preview_lines: 2,
      next_offset: null,
      line_cut: false,
      invalid_utf8_replaced: true,
    });
  });

  it("keeps a Latin-1 byte at the start of a page", async () => {
    // A cp1252 degree sign (0xB0) at the start of the file: shown as U+FFFD, never dropped.
    const file = new Uint8Array([0xb0, ...encode("C\tok\n")]);
    const { ctx } = galaxy(file.length, { file });
    const preview = previewOf(await getDatasetDetails({ datasetId: "d1", offset: 0 }, ctx));
    expect(preview.lines).toBe("\ufffdC\tok");
    expect(preview.invalid_utf8_replaced).toBe(true);
  });

  it("does not follow a redirect", async () => {
    const { ctx } = galaxy(TWELVE.length, { status: 302, body: "" });
    const out = await getDatasetDetails({ datasetId: "d1", offset: 0 }, ctx);
    expect(previewOf(out).error).toBe(
      "Preview unavailable: Galaxy answered 302 and redirects are not followed -- check GALAXY_URL",
    );
  });

  it("does not read a reply that ignored the range", async () => {
    const { ctx } = galaxy(TWELVE.length, { status: 200, body: TWELVE });
    const out = await getDatasetDetails({ datasetId: "d1", offset: 0 }, ctx);
    expect(previewOf(out).error).toBe("Preview unavailable: Galaxy answered the range request with HTTP 200");
  });

  it("says why a dataset that is not ok gives no page", async () => {
    const { ctx } = galaxy(TWELVE.length, undefined, { state: "running" });
    const out = await getDatasetDetails({ datasetId: "d1", offset: 0 }, ctx);
    expect(previewOf(out)).toEqual({ lines: null, error: "No preview: the dataset is in the 'running' state, not 'ok'" });
  });

  it.each([
    [{ offset: -1 }, "offset must be 0 or greater (got -1)"],
    [{ offset: 0, previewLines: 0 }, "preview_lines must be at least 1 when offset is given (got 0)"],
    [{ offset: 0, includePreview: false }, "offset reads into the preview, so it needs include_preview"],
  ])("refuses %o before anything is sent", async (args, refusal) => {
    const { ctx, sent } = galaxy(TWELVE.length);
    await expect(getDatasetDetails({ datasetId: "d1", ...args }, ctx)).rejects.toThrow(refusal);
    expect(sent).toHaveLength(0);
  });
});
