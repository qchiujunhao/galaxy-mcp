import { execFileSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { downloadDatasetOp, downloadDataset } from "../../src/operations/download-dataset";
import { mockClient } from "../util/mock-client";
import { createGalaxyContext, DEFAULT_POLL } from "../../src/context";
import type { GalaxyContext } from "../../src/context";
import { GalaxyConnectionError, GalaxyValidationError } from "../../src/errors";

const ctxWith = (client: any): GalaxyContext => ({ client, poll: DEFAULT_POLL });
const body = (...bytes: number[]) => new Blob([new Uint8Array(bytes)]).stream();

describe("download_dataset", () => {
  it("(a) state ok, no filePath: reports the size and the metadata, and no content", async () => {
    const client = mockClient({
      GET: (path, _init) => {
        if (path.includes("/display")) {
          return {
            data: body(1, 2, 3),
            response: { status: 200 },
          };
        }
        // metadata GET
        return {
          data: { id: "d1", name: "my-data", file_ext: "txt", state: "ok", genome_build: "hg19", file_size: 100 },
          response: { status: 200 },
        };
      },
    });
    const out = await downloadDataset({ datasetId: "d1" }, ctxWith(client));
    expect(out.content_available).toBe(true);
    expect(out.suggested_filename).toBe("my-data.txt");
    expect(out.file_size).toBe(100);
    expect(out.dataset_info.state).toBe("ok");
    expect(out.dataset_id).toBe("d1");
    // content_available is about Galaxy, not about this object: no key here carries the bytes.
    expect(Object.keys(out).sort()).toEqual([
      "content_available",
      "dataset_id",
      "dataset_info",
      "file_size",
      "suggested_filename",
    ]);
  });

  it("(b) state running -> refuses, and says how to download anyway", async () => {
    const client = mockClient({
      GET: (_path, _init) => {
        return {
          data: { id: "d2", name: "my-data", file_ext: "txt", state: "running", genome_build: "hg19", file_size: 0 },
          response: { status: 200 },
        };
      },
    });
    await expect(downloadDataset({ datasetId: "d2" }, ctxWith(client))).rejects.toThrow(
      "Failed to download dataset 'd2': Dataset 'd2' is in state 'running', not 'ok'. " +
        "Set require_ok_state=False to download anyway.",
    );
  });

  it("requireOkState=false bypasses state check", async () => {
    const client = mockClient({
      GET: (path, _init) => {
        if (path.includes("/display")) {
          return { data: body(5, 6), response: { status: 200 } };
        }
        return {
          data: { id: "d3", name: "my-data", file_ext: "txt", state: "error", genome_build: null, file_size: 50 },
          response: { status: 200 },
        };
      },
    });
    const out = await downloadDataset({ datasetId: "d3", requireOkState: false }, ctxWith(client));
    expect(out.content_available).toBe(true);
    expect(out.file_size).toBe(50);
  });

  describe("requireOkState=false on a dataset that is not finished", () => {
    const poll = { ...DEFAULT_POLL, intervalMs: 1, maxIntervalMs: 1 };
    const galaxy = (asked: string[], ...states: string[]) =>
      mockClient({
        GET: (path, init) => {
          asked.push(path);
          if (init.signal?.aborted) throw new GalaxyConnectionError("This operation was aborted");
          if (path.includes("/display")) return { data: body(5, 6) };
          return { data: { name: "my-data", state: states.length > 1 ? states.shift() : states[0] } };
        },
      });

    it("waits for its final state, then downloads it whatever that is", async () => {
      const asked: string[] = [];
      const ctx = { client: galaxy(asked, "running", "setting_metadata", "error"), poll };
      const out = await downloadDataset({ datasetId: "d3", requireOkState: false }, ctx);
      expect(out.dataset_info.state).toBe("error");
      expect(asked.map((path) => path.includes("/display"))).toEqual([false, false, false, true]);
    });

    it.each(["new", "upload", "queued", "paused", "deferred"])("lets Galaxy answer for %s, without waiting", async (state) => {
      const said = `The dataset you are attempting to view is ${state}`;
      let reads = 0;
      const client = mockClient({
        GET: (path) =>
          path.includes("/display")
            ? { error: { err_msg: said }, response: { status: 409 } }
            : { data: { name: "my-data", state: reads++ === 0 ? state : "ok" } },
      });
      const failure = await downloadDataset({ datasetId: "d3", requireOkState: false }, { client, poll }).catch((err) => err);
      expect(failure).toBeInstanceOf(GalaxyValidationError);
      expect(failure.message).toBe(said);
      expect(reads).toBe(1);
    });

    it("gives up at the poll timeout, with nothing fetched", async () => {
      const asked: string[] = [];
      const ctx = { client: galaxy(asked, "running"), poll: { ...poll, timeoutMs: 5 } };
      await expect(downloadDataset({ datasetId: "d3", requireOkState: false }, ctx)).rejects.toThrow(
        "Failed to download dataset 'd3': timed out waiting for it to finish (state 'running').",
      );
      expect(asked.some((path) => path.includes("/display"))).toBe(false);
    });

    it("stops waiting when the signal aborts", async () => {
      const abort = new AbortController();
      const ctx = { client: galaxy([], "running"), poll: DEFAULT_POLL, signal: abort.signal };
      const failure = downloadDataset({ datasetId: "d3", requireOkState: false }, ctx).catch((err) => err);
      setTimeout(() => abort.abort(), 10);
      expect(await failure).toBeInstanceOf(GalaxyConnectionError);
    });
  });

  it("declares useDefaultFilename, and changes nothing either way -- as Python does", async () => {
    // Python takes the argument and never reads it: both branches of its body pass the
    // literal use_default_filename=False to bioblend. The name it once stood for comes back
    // as suggested_filename instead, which is what this pins on both settings.
    const meta = { id: "d4", name: "reads", file_ext: "fastq", state: "ok", file_size: 9 };
    const asked: string[] = [];
    const client = mockClient({
      GET: (path) => {
        asked.push(path);
        return path.includes("/display")
          ? { data: body(7), response: { status: 200 } }
          : { data: meta, response: { status: 200 } };
      },
    });
    const on = await downloadDataset({ datasetId: "d4", useDefaultFilename: true }, ctxWith(client));
    const off = await downloadDataset({ datasetId: "d4", useDefaultFilename: false }, ctxWith(client));
    expect(on).toEqual(off);
    expect(on.suggested_filename).toBe("reads.fastq");
    expect(on.file_path).toBeUndefined();
    expect(asked).toHaveLength(4);
  });

  it("advertises Python's default for it", () => {
    expect(downloadDatasetOp.input.useDefaultFilename.parse(undefined)).toBe(true);
  });

  it("is not read-only, because filePath overwrites a local file, and says where the bytes go", () => {
    // readOnlyHint means "does not modify its environment", and the filePath branch modifies
    // it. Python's read tag is about the server only, which the summary also states, so the
    // two surfaces disagree on purpose -- see the intentional row in the parity registry.
    expect(downloadDatasetOp.readOnly).toBe(false);
    expect(downloadDatasetOp.summary).toContain("written to that local path");
    expect(downloadDatasetOp.summary).toContain("overwriting what is there");
    expect(downloadDatasetOp.summary).toContain("Nothing on the Galaxy server is changed");
  });

  it("promises no bytes it does not hand back", () => {
    // The no-filePath result is metadata only, so the summary has to say that
    // filePath is the way to the content and must not offer it any other way.
    expect(downloadDatasetOp.summary).toContain("the only way to get them");
    expect(downloadDatasetOp.summary).toContain("nothing is downloaded");
    expect(downloadDatasetOp.summary).not.toMatch(/in memory|in-memory/);
    expect(downloadDatasetOp.input.filePath.description).toContain("no content");
    expect(downloadDatasetOp.input.filePath.description).not.toMatch(/in memory|in-memory/);
  });
});

describe("download_dataset over HTTP", () => {
  const CHUNK = Buffer.alloc(64 * 1024, "A");
  const windows = process.platform === "win32";
  // Permission bits do not stop root, and Windows has none.
  const noPermissions = windows || process.getuid?.() === 0;

  let server: Server;
  let base: string;
  let dir: string;
  let display: (res: ServerResponse) => void;
  let displayed: string[];

  beforeEach(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "galaxy-ops-download-")));
    displayed = [];
    server = createServer((req, res) => {
      if (req.url!.includes("/display")) {
        displayed.push(req.url!);
        return display(res);
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ id: "d1", name: "reads", file_ext: "bam", state: "ok", file_size: 1234 }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  const download = (filePath?: string, signal?: AbortSignal) =>
    downloadDataset({ datasetId: "d1", filePath }, createGalaxyContext({ baseUrl: base, apiKey: "k", signal }));

  it("leaves the content unread without filePath", async () => {
    const closed = new Promise<void>((resolve) => {
      display = (res) => {
        res.on("close", resolve);
        res.write(CHUNK); // and never ends
      };
    });
    const out = await download();
    expect(out).toMatchObject({ content_available: true, file_size: 1234 });
    await closed;
  });

  it("does not hold the dataset in memory", async () => {
    const chunks = 4096; // 256 MB
    let peak = 0;
    display = async (res) => {
      for (let sent = 0; sent < chunks; sent++) {
        peak = Math.max(peak, process.memoryUsage().arrayBuffers);
        if (!res.write(CHUNK)) await once(res, "drain");
      }
      res.end();
    };
    const before = process.memoryUsage().arrayBuffers;
    const filePath = join(dir, "out.bam");
    const out = await download(filePath);
    expect(out.file_size).toBe(chunks * CHUNK.length);
    expect(statSync(filePath).size).toBe(chunks * CHUNK.length);
    // Uncollected chunks come to some 40 MB; the whole dataset would be at least 256.
    expect(peak - before).toBeLessThan(128 * 1024 * 1024);
  }, 60_000);

  it("replaces the file only once the download is complete", async () => {
    const target = join(dir, "out.bam");
    writeFileSync(target, "old");
    let finish = () => {};
    display = (res) => {
      res.write("new ");
      finish = () => res.end("content");
    };
    const done = download(target);
    const part = await vi.waitFor(() => {
      const found = readdirSync(dir).find((name) => name.endsWith(".part"));
      expect(readFileSync(join(dir, found!), "utf8")).toBe("new ");
      return found!;
    });
    expect(part).toMatch(/^\.galaxy-mcp-download-/);
    expect(readFileSync(target, "utf8")).toBe("old");
    finish();
    expect((await done).file_size).toBe("new content".length);
    expect(readFileSync(target, "utf8")).toBe("new content");
    expect(readdirSync(dir)).toEqual(["out.bam"]);
  });

  it("keeps the old file when the connection drops halfway", async () => {
    const target = join(dir, "out.bam");
    writeFileSync(target, "old");
    display = (res) => {
      res.setHeader("content-length", 2 * CHUNK.length);
      res.write(CHUNK, () => res.destroy());
    };
    const failure = await download(target).catch((err) => err);
    expect(failure).toBeInstanceOf(GalaxyConnectionError);
    expect(failure.message).toContain("Failed to download dataset 'd1': the transfer stopped before it was complete");
    expect(readFileSync(target, "utf8")).toBe("old");
    expect(readdirSync(dir)).toEqual(["out.bam"]);
  });

  it("stops when the signal aborts", async () => {
    const target = join(dir, "out.bam");
    writeFileSync(target, "old");
    const abort = new AbortController();
    const closed = new Promise<void>((resolve) => {
      display = (res) => {
        res.on("close", resolve);
        res.write(CHUNK);
      };
    });
    const failure = download(target, abort.signal).catch((err) => err);
    await vi.waitFor(() => expect(displayed).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 100));
    // A long download outlives its Request object, and the signal given to fetch dies with that.
    setFlagsFromString("--expose-gc");
    runInNewContext("gc")();
    await new Promise((resolve) => setTimeout(resolve, 20));
    abort.abort();
    expect(await failure).toBeInstanceOf(GalaxyConnectionError);
    await closed;
    expect(readFileSync(target, "utf8")).toBe("old");
    expect(readdirSync(dir)).toEqual(["out.bam"]);
  });

  it("saves an empty dataset as an empty file", async () => {
    display = (res) => res.writeHead(200, { "content-length": 0 }).end();
    const target = join(dir, "out.bam");
    expect((await download(target)).file_size).toBe(0);
    expect(statSync(target).size).toBe(0);
  });

  it.each([204, 500])("fails on HTTP %i and writes nothing", async (status) => {
    display = (res) => res.writeHead(status).end();
    await expect(download(join(dir, "out.bam"))).rejects.toThrow(`HTTP ${status}`);
    expect(readdirSync(dir)).toEqual([]);
  });

  it.each(["X-Accel-Redirect", "X-Sendfile"])("refuses a reply handed to the web proxy with %s", async (header) => {
    display = (res) => res.writeHead(200, { [header]: "/files/x.dat", "content-length": 0 }).end();
    const failure = await download(join(dir, "out.bam")).catch((err) => err);
    expect(failure).toBeInstanceOf(GalaxyValidationError);
    expect(failure.message).toContain(`(${header})`);
    expect(failure.message).toContain("Connect through the proxy");
    expect(readdirSync(dir)).toEqual([]);
  });

  it.each([
    ["the web proxy", 200, { "X-Accel-Redirect": "/files/x.dat" }],
    ["a 206", 206, {}],
  ])("closes the connection when it refuses %s with a body", async (_what, status, headers) => {
    const closed = new Promise<void>((resolve) => {
      display = (res) => {
        res.on("close", resolve);
        res.writeHead(status, headers).write(CHUNK);
      };
    });
    await expect(download()).rejects.toThrow();
    await closed;
  });

  it.skipIf(windows)("keeps the mode of the file it replaces, and gives a new one the usual mode", async () => {
    display = (res) => res.end("new");
    const old = join(dir, "old.bam");
    writeFileSync(old, "old");
    chmodSync(old, 0o666); // Wider than the usual umask leaves a new file.
    await download(old);
    expect(statSync(old).mode & 0o7777).toBe(0o666);

    writeFileSync(join(dir, "plain"), "");
    await download(join(dir, "new.bam"));
    expect(statSync(join(dir, "new.bam")).mode).toBe(statSync(join(dir, "plain")).mode);
  });

  it.skipIf(windows)("writes through a symlink, also to a file that is not there yet", async () => {
    display = (res) => res.end("new");
    mkdirSync(join(dir, "data"));
    writeFileSync(join(dir, "data", "real.bam"), "old");
    for (const file of ["real.bam", "missing.bam"]) {
      const link = join(dir, `link-${file}`);
      symlinkSync(join("data", file), link);
      await download(link);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(dir, "data", file), "utf8")).toBe("new");
    }
  });

  describe("refuses, before the content is fetched,", () => {
    const refused = async (filePath: string, why: string) => {
      const failure = await download(filePath).catch((err) => err);
      expect(failure).toBeInstanceOf(GalaxyValidationError);
      expect(failure.message).toBe(`Failed to download dataset 'd1': ${why}`);
      expect(displayed).toEqual([]);
    };

    it("a directory, and a path that names one", async () => {
      await refused(dir, `'${dir}' is a directory, not a file path.`);
      await refused(`${dir}/new/`, `'${dir}/new/' ends in a separator, so it names a directory.`);
    });

    it("a path in a directory that does not exist", async () => {
      const inMissing = join(dir, "nope", "out.bam");
      await refused(inMissing, `The directory for '${inMissing}' does not exist.`);
      const file = join(dir, "file");
      writeFileSync(file, "old");
      await refused(join(file, "out.bam"), `The directory for '${join(file, "out.bam")}' does not exist.`);
    });

    it.skipIf(windows)("a FIFO", async () => {
      const fifo = join(dir, "pipe");
      execFileSync("mkfifo", [fifo]);
      await refused(fifo, `'${fifo}' exists and is not a regular file.`);
    });

    it.skipIf(windows)("a symlink loop", async () => {
      symlinkSync(join(dir, "b"), join(dir, "a"));
      symlinkSync(join(dir, "a"), join(dir, "b"));
      await refused(join(dir, "a"), `'${join(dir, "a")}' is a symlink that does not resolve (a loop?).`);
    });

    it.skipIf(noPermissions)("a read-only file, and a file in a read-only directory", async () => {
      const file = join(dir, "out.bam");
      writeFileSync(file, "old");
      chmodSync(file, 0o444);
      await refused(file, `'${file}' exists and is not writable.`);
      chmodSync(file, 0o644);
      chmodSync(dir, 0o555);
      await refused(file, `The directory for '${file}' is not writable.`);
      chmodSync(dir, 0o600); // Writable, but nothing in it can be reached.
      await refused(file, `The directory for '${file}' is not writable.`);
      chmodSync(dir, 0o755);
      expect(readFileSync(file, "utf8")).toBe("old");
    });
  });
});
