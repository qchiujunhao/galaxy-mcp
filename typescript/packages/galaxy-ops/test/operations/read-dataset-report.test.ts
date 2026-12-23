/**
 * read_dataset_report reads a dataset's stored bytes and answers with a window of its text and,
 * when asked, a picture under IMAGE_BYTES. The golden cases pin the envelope against the Python
 * server; these pin what the envelope cannot show: the pictures themselves, and the request.
 */
import { gzipSync } from "node:zlib";
import { describe, it, expect } from "vitest";
import { decode as decodePng, encode as encodePng } from "fast-png";
import jpeg from "jpeg-js";
import {
  IMAGE_BYTES,
  IMAGE_EDGE,
  MAX_DATASET_BYTES,
  readReport,
  window,
  type ReportRead,
  type ReportRequest,
} from "../../src/dataset-report";
import { readDatasetReportOp } from "../../src/operations/read-dataset-report";
import { runWithEnvelope } from "../../src/operations/registry";
import { GalaxyValidationError } from "../../src/errors";
import { mockClient } from "../util/mock-client";
import { DEFAULT_POLL, type GalaxyContext } from "../../src/context";

const ask = (over: Partial<ReportRequest> = {}): ReportRequest => ({
  page: 1,
  offset: 0,
  maxChars: 20000,
  includeImage: false,
  imageIndex: 0,
  ...over,
});

/** readReport and a window of maxChars, with HTML known by its extension alone. */
async function read(raw: Uint8Array, extension: string, request: ReportRequest) {
  const { report, picture } = await readReport(raw, extension, request, async () => extension === "html");
  return { window: window(report, request.offset, request.maxChars, () => 0), picture };
}

/** One page of 7-point type in two columns, as dense as a journal article. */
function paperPdf(): Uint8Array {
  const words = "reads were aligned to the reference and counted per gene before testing".split(" ");
  const lines: string[] = [];
  for (let row = 0; row < 95; row++) {
    const line = Array.from({ length: 13 }, (_, i) => words[(row + i) % words.length]).join(" ");
    for (const left of [30, 310]) lines.push(`BT /F1 7 Tf ${left} ${(770 - 8.5 * row).toFixed(1)} Td (${line}) Tj ET`);
  }
  return pdf([""], lines.join(" "));
}

/**
 * A PDF with one line of text per page and a vector figure (a line and a box) under it.
 * `stream` replaces every page's content, for a page drawn some other way.
 */
function pdf(pages: string[], stream?: string): Uint8Array {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + 2 * i} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  pages.forEach((line, i) => {
    const content =
      stream ??
      `BT /F1 18 Tf 72 720 Td (${line}) Tj ET ` +
        "0 0 1 RG 4 w 72 500 m 300 650 l S 0.8 0.2 0.2 rg 100 400 150 80 re f";
    objects.push(
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] " +
        `/Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + 2 * i} 0 R >>`,
    );
    objects.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  });
  let out = "%PDF-1.4\n";
  const offsets = objects.map((body, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const at of offsets) out += `${String(at).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(out, "latin1"));
}

/** A PNG of noise over a gradient, which no PNG encoder compresses well. */
function noisyPng(width: number, height: number): Uint8Array {
  const data = new Uint8Array(width * height * 3);
  let seed = 1;
  for (let i = 0; i < data.length; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    data[i] = ((i % (width * 3)) / 12 + (seed & 63)) & 255;
  }
  return encodePng({ width, height, data, channels: 3 });
}

const tinyPng = (): Uint8Array =>
  encodePng({ width: 4, height: 3, data: new Uint8Array(4 * 3 * 3).fill(200), channels: 3 });

const fastqcHtml = (figure: Uint8Array): Uint8Array =>
  new TextEncoder().encode(
    "<html><head><title>FastQC Report</title><script>var x = 1;</script></head><body>" +
      "<h1>FastQC Report</h1><ul><li>[PASS] Basic Statistics</li></ul>" +
      "<table><tr><th>Measure</th><th>Value</th></tr><tr><td>%GC</td><td colspan=2>48</td></tr></table>" +
      `<img alt="Per base quality graph" src="data:image/png;base64,${Buffer.from(figure).toString("base64")}">` +
      '<img alt="Logo" src="logo.png"></body></html>',
  );

describe("read_dataset_report on a PDF", () => {
  const twoPages = pdf(["Quality report", "Mapping rate 97 percent"]);

  it("reads one page's text and counts the pages", async () => {
    const { window, picture } = await read(twoPages, "pdf", ask());
    expect(window).toMatchObject({ kind: "pdf", text: "Quality report", page: 1, page_count: 2, next_page: 2 });
    expect(picture).toBeNull();
  });

  it("draws the page, figure and all, fitted to the edge and the byte limit", async () => {
    const { window, picture } = await read(twoPages, "pdf", ask({ page: 2, includeImage: true }));
    expect(window.image_returned).toBe(true);
    expect(picture!.data.length).toBeLessThanOrEqual(IMAGE_BYTES);
    const { width, height } =
      picture!.mimeType === "image/png" ? decodePng(picture!.data) : jpeg.decode(picture!.data);
    expect(Math.max(width, height)).toBeLessThanOrEqual(IMAGE_EDGE);
    // The red box and the blue line, each where the page puts it and in its own colour, so a
    // swap of the red and blue channels would show.
    const decoded = picture!.mimeType === "image/png" ? decodePng(picture!.data) : jpeg.decode(picture!.data);
    const channels = "channels" in decoded ? decoded.channels : 4;
    const near = (pointX: number, pointY: number) => {
      const x = Math.round((pointX / 612) * width);
      const y = Math.round(((792 - pointY) / 792) * height);
      const around: number[][] = [];
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const i = ((y + dy) * width + x + dx) * channels;
          around.push([decoded.data[i]!, decoded.data[i + 1]!, decoded.data[i + 2]!]);
        }
      }
      return around;
    };
    expect(near(175, 440).every(([r, g, b]) => r! > 150 && g! < 100 && b! < 100), "the red box").toBe(true);
    expect(near(186, 575).some(([r, g, b]) => b! > 150 && r! < 100 && g! < 100), "the blue line").toBe(true);
  });

  it("keeps a dense page legible when it has to shrink", async () => {
    const { picture } = await read(paperPdf(), "pdf", ask({ includeImage: true }));
    expect(picture!.data.length).toBeLessThanOrEqual(IMAGE_BYTES);
    const { width, height } =
      picture!.mimeType === "image/png" ? decodePng(picture!.data) : jpeg.decode(picture!.data);
    expect(Math.max(width, height)).toBeGreaterThanOrEqual(600);
  });

  it("refuses a page past the end and bytes that are not a PDF", async () => {
    await expect(read(twoPages, "pdf", ask({ page: 3 }))).rejects.toThrow(
      "page 3 is past the end: this PDF has 2 pages.",
    );
    await expect(read(new TextEncoder().encode("<html>"), "pdf", ask())).rejects.toBeInstanceOf(
      GalaxyValidationError,
    );
  });
});

describe("read_dataset_report on HTML", () => {
  it("reads the visible text and lists the figures", async () => {
    const { window } = await read(fastqcHtml(tinyPng()), "html", ask());
    expect(window.text).toContain("# FastQC Report");
    expect(window.text).toContain("\n%GC\t48");
    expect(window.text).not.toContain("var x");
    expect(window.figures).toEqual([
      { index: 0, label: "Per base quality graph", available: true },
      { index: 1, label: "Logo", available: false },
    ]);
    expect(window.limitations).toContain("Tables with merged cells are flattened to tab-separated rows.");
  });

  it("lists a figure of several megabytes without asking for it", async () => {
    const figure = new Uint8Array(6_000_000);
    figure.set([0x89, ...Buffer.from("PNG\r\n\x1a\n")]);
    const { window } = await read(fastqcHtml(figure), "html", ask());
    expect(window.figures[0]).toEqual({ index: 0, label: "Per base quality graph", available: true });
  });

  it("reads each table row as one line and folds source whitespace", async () => {
    const page =
      "<p>General\n      statistics</p><table>\n <tr>\n  <td>A</td>\n  <td>97%</td>\n" +
      " </tr>\n <tr><td><div>B</div><p>two</p></td><td>1</td></tr>\n</table>";
    const { window } = await read(new TextEncoder().encode(page), "html", ask());
    expect(window.text).toBe("General statistics\n\nA\t97%\nB two\t1");
  });

  it("keeps the whitespace of preformatted text", async () => {
    const page =
      "<p>Counts</p>\n<pre>\ngene\tcount\nBRCA1\t  12\n\n\nTP53\t7\n</pre>" +
      "<p>after   this</p><textarea>a  b</textarea>";
    const { window } = await read(new TextEncoder().encode(page), "html", ask());
    expect(window.text).toBe("Counts\n\ngene\tcount\nBRCA1\t  12\n\n\nTP53\t7\n\n\nafter this\na  b");
  });

  it("folds the whitespace of a figure's alt text", async () => {
    const page = '<p>Plots</p><img alt="Per base\n      sequence   quality " src="plot.png">';
    const { window } = await read(new TextEncoder().encode(page), "html", ask());
    expect(window.figures).toEqual([{ index: 0, label: "Per base sequence quality", available: false }]);
    expect(window.text).toBe("Plots\n[Figure 0: Per base sequence quality]");
  });

  it("returns the embedded figure asked for as a PNG", async () => {
    const { picture } = await read(fastqcHtml(tinyPng()), "html", ask({ includeImage: true }));
    expect(picture!.mimeType).toBe("image/png");
    expect(decodePng(picture!.data)).toMatchObject({ width: 4, height: 3 });
  });
});

describe("read_dataset_report on pictures", () => {
  it("scales a large PNG down and compresses it under the byte limit", async () => {
    const big = noisyPng(2000, 1500);
    expect(big.length).toBeGreaterThan(IMAGE_BYTES);
    const { window, picture } = await read(big, "png", ask({ includeImage: true }));
    expect(window.kind).toBe("image");
    expect(picture!.data.length).toBeLessThanOrEqual(IMAGE_BYTES);
    const { width, height } = jpeg.decode(picture!.data);
    expect(width).toBeLessThanOrEqual(IMAGE_EDGE);
    expect(width / height).toBeCloseTo(2000 / 1500, 1);
  });

  it("sends a picture without colour as one grey channel", async () => {
    const levels = Array.from({ length: 64 * 48 }, (_, i) => (i * 7) % 256);
    const grey = encodePng({ width: 64, height: 48, data: new Uint8Array(levels.flatMap((v) => [v, v, v])), channels: 3 });
    const { picture } = await read(grey, "png", ask({ includeImage: true }));
    const shown = decodePng(picture!.data);
    expect([picture!.mimeType, shown.channels]).toEqual(["image/png", 1]);
    expect([...shown.data]).toEqual(levels);
    const colour = await read(noisyPng(64, 48), "png", ask({ includeImage: true }));
    expect(decodePng(colour.picture!.data).channels).toBe(4);
  });

  it("passes a small GIF through and refuses a large one", async () => {
    const gif = new Uint8Array([...Buffer.from("GIF89a"), ...new Array(40).fill(0)]);
    const { picture } = await read(gif, "gif", ask({ includeImage: true }));
    expect(picture).toEqual({ mimeType: "image/gif", data: gif });
    const large = new Uint8Array(IMAGE_BYTES + 1);
    large.set(Buffer.from("GIF89a"));
    await expect(read(large, "gif", ask())).rejects.toThrow("Only PNG and JPEG images");
  });
});

describe("read_dataset_report on text", () => {
  it("reads gzip decompressed", async () => {
    const { window } = await read(new Uint8Array(gzipSync("@r1\nACGT\n")), "fastqsanger.gz", ask());
    expect(window).toMatchObject({ kind: "text", text: "@r1\nACGT\n" });
  });

  it("keeps what comes before a cut inside a character", async () => {
    const cut = MAX_DATASET_BYTES - 1;
    const data = Buffer.concat([Buffer.alloc(cut, "a"), Buffer.from("µ more")]);
    const { window } = await read(new Uint8Array(gzipSync(data)), "tabular.gz", ask({ maxChars: 10, offset: cut - 5 }));
    expect(window).toMatchObject({ text: "aaaaa", total_characters: cut });
    expect(window.limitations).toEqual([`Only the first ${MAX_DATASET_BYTES} bytes of the decompressed content were read.`]);
  });

  it("counts a window in code points, as Python does", async () => {
    const table = new TextEncoder().encode("a\tα𝛃\nb\t𝛃𝛃\n");
    const first = await read(table, "tabular", ask({ maxChars: 4 }));
    expect(first.window).toMatchObject({ text: "a\tα𝛃", total_characters: 10, next_offset: 4 });
    const next = await read(table, "tabular", ask({ offset: 4, maxChars: 4 }));
    expect(next.window).toMatchObject({ text: "\nb\t𝛃", next_offset: 8 });
  });

  it("reads a Latin-1 table with replacement characters", async () => {
    const { window } = await read(new Uint8Array(Buffer.from("gène\t1\n", "latin1")), "tabular", ask());
    expect(window.text).toBe("g\ufffdne\t1\n");
    expect(window.limitations).toEqual(["The text is not valid UTF-8; replacement characters may hide some of it."]);
  });

  it("reads a coloured log without its escape codes", async () => {
    const log = "\x1b[1;31mERROR\x1b[0m failed\x0cpage two\n\x1b7done\n";
    const { window } = await read(new TextEncoder().encode(log), "txt", ask());
    expect(window.text).toBe("ERROR failed\x0cpage two\ndone\n");
  });

  it("refuses binary content", async () => {
    await expect(read(new Uint8Array([66, 65, 77, 1, 0, 0]), "bam", ask())).rejects.toThrow(
      "This dataset is binary",
    );
  });
});

describe("a read_dataset_report window", () => {
  it("drops figures before its last character", () => {
    const report: ReportRead = {
      kind: "html",
      text: "x".repeat(100),
      page: 1,
      page_count: 1,
      next_page: null,
      figures: [0, 1].map((index) => ({ index, label: "Figure", available: false })),
      image_returned: false,
      limitations: [],
    };
    // A figure costs more than half the budget, and each character a thousandth of it.
    const data = window(report, 0, 50000, (d) => 100_000 * d.figures.length + 1000 * d.text.length);
    expect([data.figures.length, data.characters_returned, data.next_offset]).toEqual([1, 48, 48]);
    expect(data.limitations).toEqual([
      "The text stops before max_chars to keep the result within 150000 characters; read on from next_offset.",
      "Only the first 1 figures are listed, to keep the result within its size limit.",
    ]);
  });
});

/**
 * An excerpt of Galaxy's /api/datatypes/types_and_mapping, as usegalaxy.org answers it: classes
 * by their full path, and a datatype added in the registry's configuration under a class of its
 * own (galaxy.datatypes.registry.Html) that subclasses the one html names.
 */
const classes = (...names: string[]) => Object.fromEntries(names.map((name) => [`galaxy.datatypes.${name}`, true]));
const DATATYPES_MAPPING = {
  ext_to_class_name: {
    html: "galaxy.datatypes.text.Html",
    "ludwig_report.html": "galaxy.datatypes.registry.Html",
    "immuneml_receptors.html": "galaxy.datatypes.registry.Html",
    hocr: "galaxy.datatypes.text.Hocr",
    txt: "galaxy.datatypes.data.Text",
  },
  class_to_classes: {
    "galaxy.datatypes.text.Html": classes("data.Data", "data.Text", "text.Html"),
    "galaxy.datatypes.registry.Html": classes("data.Data", "data.Text", "registry.Html", "text.Html"),
    "galaxy.datatypes.text.Hocr": classes("data.Data", "data.Text", "text.Hocr", "text.Html"),
    "galaxy.datatypes.data.Text": classes("data.Data", "data.Text"),
  },
};

/** The op run on a dataset of this extension and these bytes, with Galaxy's datatype classes. */
async function readDataset(extension: string, body: string) {
  const client = mockClient({
    GET: (path) => {
      if (path === "/api/datasets/{dataset_id}") {
        return { data: { name: "model.html", state: "ok", file_ext: extension, file_size: 100 }, response: { status: 200 } };
      }
      if (path === "/api/datatypes/types_and_mapping") {
        return { data: { datatypes_mapping: DATATYPES_MAPPING }, response: { status: 200 } };
      }
      return { data: new TextEncoder().encode(body).buffer, response: { status: 200 } };
    },
  });
  return runWithEnvelope(
    readDatasetReportOp,
    { datasetId: "d1", page: 1, offset: 0, maxChars: 20000, includeImage: false, imageIndex: 0 },
    { client, poll: DEFAULT_POLL },
  );
}

describe("the read_dataset_report op", () => {
  it.each(["ludwig_report.html", "immuneml_receptors.html", "hocr"])(
    "reads %s, a datatype built on Galaxy's Html class, as HTML",
    async (extension) => {
      const page = "<html><head><script>var x = 1;</script></head><body><p>accuracy 0.93</p></body></html>";
      const result = await readDataset(extension, page);
      expect(result.data).toMatchObject({ kind: "html", text: "accuracy 0.93" });
    },
  );

  it("asks Galaxy for its datatype classes once, and again only after a failure", async () => {
    let asked = 0;
    const client = mockClient({
      GET: (path) => {
        if (path === "/api/datasets/{dataset_id}") {
          return { data: { name: "page.hocr", state: "ok", file_ext: "hocr", file_size: 100 }, response: { status: 200 } };
        }
        if (path === "/api/datatypes/types_and_mapping") {
          asked++;
          return asked === 1
            ? { error: "<html><body>503 Service Unavailable</body></html>", response: { status: 503 } }
            : { data: { datatypes_mapping: DATATYPES_MAPPING }, response: { status: 200 } };
        }
        return { data: new TextEncoder().encode("<p>accuracy</p>").buffer, response: { status: 200 } };
      },
    });
    const ctx: GalaxyContext = { client, poll: DEFAULT_POLL };
    const readOnce = () =>
      runWithEnvelope(
        readDatasetReportOp,
        { datasetId: "d1", page: 1, offset: 0, maxChars: 20000, includeImage: false, imageIndex: 0 },
        ctx,
      );
    // Without the classes the datatype is not known to be HTML, so it is read as its markup.
    expect((await readOnce()).data).toMatchObject({ kind: "text", text: "<p>accuracy</p>" });
    expect((await readOnce()).data).toMatchObject({ kind: "html", text: "accuracy" });
    expect((await readOnce()).data).toMatchObject({ kind: "html", text: "accuracy" });
    expect(asked).toBe(2);
  });

  it("reads a datatype not built on Html as text, markup and all", async () => {
    const result = await readDataset("txt", "<p>accuracy</p>");
    expect(result.data).toMatchObject({ kind: "text", text: "<p>accuracy</p>" });
  });

  it("asks for the stored bytes and sends the picture beside the envelope", async () => {
    const requests: { path: string; init: any }[] = [];
    const client = mockClient({
      GET: (path, init) => {
        requests.push({ path, init });
        if (path === "/api/datasets/{dataset_id}") {
          return {
            data: { id: "d1", name: "plot.png", state: "ok", file_ext: "png", file_size: 100 },
            response: { status: 200 },
          };
        }
        return { data: tinyPng().buffer, response: { status: 200 } };
      },
    });
    const ctx: GalaxyContext = { client, poll: DEFAULT_POLL };
    const result = await runWithEnvelope(
      readDatasetReportOp,
      { datasetId: "d1", page: 1, offset: 0, maxChars: 20000, includeImage: true, imageIndex: 0 },
      ctx,
    );
    expect(requests[1]!.init.params.query).toEqual({ raw: true });
    expect(result.message).toBe("Read image dataset 'plot.png', with a picture");
    expect(result.images).toEqual([
      { mimeType: "image/png", data: expect.stringMatching(/^iVBORw0KGgo/) },
    ]);
    expect(JSON.stringify(result.data)).not.toContain("iVBORw0KGgo");
  });
});
