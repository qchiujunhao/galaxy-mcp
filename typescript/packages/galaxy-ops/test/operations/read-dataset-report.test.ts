/**
 * read_dataset_report reads a dataset's stored bytes and answers with a window of its text. The
 * golden cases pin the envelope against the Python server; these pin what the envelope cannot
 * show: the request, and how the text is read.
 */
import { gzipSync } from "node:zlib";
import { describe, it, expect } from "vitest";
import {
  MAX_DATASET_BYTES,
  readReport,
  window,
  type ReportRead,
  type ReportRequest,
} from "../../src/dataset-report";
import { readDatasetReportOp } from "../../src/operations/read-dataset-report";
import { runWithEnvelope } from "../../src/operations/registry";
import { mockClient } from "../util/mock-client";
import { DEFAULT_POLL, type GalaxyContext } from "../../src/context";

const ask = (over: Partial<ReportRequest> = {}): ReportRequest => ({ offset: 0, maxChars: 20000, ...over });

/** readReport and a window of maxChars, with HTML known by its extension alone. */
async function read(raw: Uint8Array, extension: string, request: ReportRequest) {
  const report = await readReport(raw, extension, request, async () => extension === "html");
  return { window: window(report, request.offset, request.maxChars, () => 0) };
}

/** Only listed, never read, so the start of a PNG stands in for a figure. */
const PNG_START = new Uint8Array([0x89, ...Buffer.from("PNG\r\n\x1a\n")]);

const fastqcHtml = (figure: Uint8Array): Uint8Array =>
  new TextEncoder().encode(
    "<html><head><title>FastQC Report</title><script>var x = 1;</script></head><body>" +
      "<h1>FastQC Report</h1><ul><li>[PASS] Basic Statistics</li></ul>" +
      "<table><tr><th>Measure</th><th>Value</th></tr><tr><td>%GC</td><td colspan=2>48</td></tr></table>" +
      `<img alt="Per base quality graph" src="data:image/png;base64,${Buffer.from(figure).toString("base64")}">` +
      '<img alt="Logo" src="logo.png"></body></html>',
  );

describe("read_dataset_report on HTML", () => {
  it("reads the visible text and lists the figures", async () => {
    const { window } = await read(fastqcHtml(PNG_START), "html", ask());
    expect(window.text).toContain("# FastQC Report");
    expect(window.text).toContain("\n%GC\t48");
    expect(window.text).not.toContain("var x");
    expect(window.figures).toEqual([
      { index: 0, label: "Per base quality graph" },
      { index: 1, label: "Logo" },
    ]);
    expect(window.limitations).toContain("Tables with merged cells are flattened to tab-separated rows.");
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
    expect(window.figures).toEqual([{ index: 0, label: "Per base sequence quality" }]);
    expect(window.text).toBe("Plots\n[Figure 0: Per base sequence quality]");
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
      figures: [0, 1].map((index) => ({ index, label: "Figure" })),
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
    { datasetId: "d1", offset: 0, maxChars: 20000 },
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
        { datasetId: "d1", offset: 0, maxChars: 20000 },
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

  it("asks for the stored bytes", async () => {
    const requests: { path: string; init: any }[] = [];
    const client = mockClient({
      GET: (path, init) => {
        requests.push({ path, init });
        if (path === "/api/datasets/{dataset_id}") {
          return {
            data: { id: "d1", name: "report.html", state: "ok", file_ext: "html", file_size: 100 },
            response: { status: 200 },
          };
        }
        return { data: new TextEncoder().encode("<p>accuracy 0.93</p>").buffer, response: { status: 200 } };
      },
    });
    const ctx: GalaxyContext = { client, poll: DEFAULT_POLL };
    const result = await runWithEnvelope(readDatasetReportOp, { datasetId: "d1", offset: 0, maxChars: 20000 }, ctx);
    expect(requests[1]!.init.params.query).toEqual({ raw: true });
    expect(result.data).toMatchObject({ kind: "html", text: "accuracy 0.93" });
    expect(result.message).toBe("Read html dataset 'report.html': characters 0 to 13 of 13");
  });
});
