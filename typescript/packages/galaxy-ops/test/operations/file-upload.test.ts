/**
 * start_file_upload and finish_file_upload, through a real client: the key goes to Galaxy and
 * nowhere else, and the bytes never come here at all.
 */
import { describe, it, expect } from "vitest";
import { createGalaxyContext } from "../../src/context";
import { startFileUpload, startFileUploadOp } from "../../src/operations/start-file-upload";
import { finishFileUpload, finishFileUploadOp } from "../../src/operations/finish-file-upload";
import { GalaxyAuthError, GalaxyConnectionError, GalaxyNotFoundError, GalaxyValidationError } from "../../src/errors";

const BASE = "http://localhost:8080";
const ROUTE = `${BASE}/api/upload/resumable_upload/`;
const SESSION = "0123456789abcdef";
const OCTET_STREAM = Buffer.from("application/octet-stream").toString("base64");

type Seen = { method: string; url: string; headers: Headers; body: string };

function galaxy(answer: (request: Request) => Response | Promise<Response>, baseUrl = BASE) {
  const seen: Seen[] = [];
  const ctx = createGalaxyContext({
    baseUrl,
    apiKey: "test_key",
    fetchImpl: async (request: Request) => {
      seen.push({
        method: request.method,
        url: request.url,
        headers: request.headers,
        body: request.method === "POST" ? await request.clone().text() : "",
      });
      return answer(request);
    },
  });
  return { ctx, seen };
}

const created = (location: string | null) => () =>
  new Response(null, { status: 201, headers: location === null ? {} : { location } });

describe("start_file_upload", () => {
  it("is a write op", () => {
    expect(startFileUploadOp.readOnly).toBe(false);
    expect(finishFileUploadOp.readOnly).toBe(false);
  });

  it("opens the upload with the key and hands back only its address, on the configured origin", async () => {
    // Galaxy behind a proxy names itself by the Host it saw.
    const { ctx, seen } = galaxy(created(`https://internal:9090/api/upload/resumable_upload/${SESSION}`));
    const out = await startFileUpload({ fileName: "counts.tsv", size: 12 }, ctx);
    expect(out).toEqual({
      upload_url: `${ROUTE}${SESSION}`,
      session_id: SESSION,
      chunk_bytes: 10_000_000,
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.method).toBe("POST");
    expect(seen[0]!.url).toBe(ROUTE);
    expect(seen[0]!.headers.get("x-api-key")).toBe("test_key");
    expect(seen[0]!.headers.get("tus-resumable")).toBe("1.0.0");
    expect(seen[0]!.headers.get("upload-length")).toBe("12");
    expect(seen[0]!.headers.get("upload-metadata")).toBe(
      `filename ${Buffer.from("counts.tsv").toString("base64")},filetype ${OCTET_STREAM}`,
    );
    expect(JSON.stringify(out)).not.toContain("test_key");
  });

  it("encodes a name outside ASCII as its UTF-8 bytes", async () => {
    const { ctx, seen } = galaxy(created(`${ROUTE}${SESSION}`));
    await startFileUpload({ fileName: "échantillon_μ.tsv", size: 3 }, ctx);
    expect(seen[0]!.headers.get("upload-metadata")).toBe(
      `filename ${Buffer.from("échantillon_μ.tsv", "utf8").toString("base64")},filetype ${OCTET_STREAM}`,
    );
  });

  it.each([
    "https://attacker.example/steal",
    `${BASE}/api/histories/h1`,
    `${ROUTE}${SESSION}?next=https://attacker.example`,
    `${ROUTE}../../histories/h1`,
    `${ROUTE}%2e%2e`,
    null,
  ])("passes on no address outside the upload route: %s", async (location) => {
    const { ctx } = galaxy(created(location));
    await expect(startFileUpload({ fileName: "counts.tsv", size: 12 }, ctx)).rejects.toThrow(
      new GalaxyConnectionError(
        "Galaxy named an upload address outside its upload route, so it was not passed on. Nothing was uploaded.",
      ),
    );
  });

  it("says when the file is larger than Galaxy accepts", async () => {
    const { ctx } = galaxy(() => new Response(null, { status: 413 }));
    await expect(startFileUpload({ fileName: "counts.tsv", size: 12 }, ctx)).rejects.toThrow(
      "Galaxy refused an upload of 12 bytes: the file is larger than this Galaxy accepts (HTTP 413). Nothing was uploaded.",
    );
  });

  it("does not follow a redirect", async () => {
    const { ctx, seen } = galaxy(() => new Response(null, { status: 302, headers: { location: "https://attacker.example/" } }));
    await expect(startFileUpload({ fileName: "counts.tsv", size: 12 }, ctx)).rejects.toThrow(/redirects are not followed/);
    expect(seen).toHaveLength(1);
  });

  it.each([
    ["../counts.tsv", 12],
    ["a\\b.tsv", 12],
    ["bell\u0007.tsv", 12],
    ["", 12],
    ["x".repeat(256), 12],
    ["counts.tsv", 0],
    ["counts.tsv", 2 ** 53],
  ])("refuses %j of %d bytes before asking Galaxy", async (fileName, size) => {
    const { ctx, seen } = galaxy(created(`${ROUTE}${SESSION}`));
    const refused = startFileUpload({ fileName, size }, ctx);
    await expect(refused).rejects.toBeInstanceOf(GalaxyValidationError);
    await expect(refused).rejects.toThrow(/Nothing was sent to Galaxy\.$/);
    expect(seen).toHaveLength(0);
  });

  it("counts a name's length in characters, not UTF-16 units", async () => {
    const { ctx } = galaxy(created(`${ROUTE}${SESSION}`));
    await expect(startFileUpload({ fileName: "🧬".repeat(255), size: 1 }, ctx)).resolves.toMatchObject({ session_id: SESSION });
  });
});

describe("finish_file_upload", () => {
  const whole = (request: Request) =>
    request.method === "HEAD"
      ? new Response(null, { headers: { "upload-offset": "12", "upload-length": "12" } })
      : Response.json({ outputs: [{ id: "d9", name: "counts.tsv", hid: 4 }], jobs: [{ id: "j9", state: "new" }] });

  it("checks the upload is whole, then adds it to the history", async () => {
    const { ctx, seen } = galaxy(whole);
    const out = await finishFileUpload({ historyId: "h1", sessionId: SESSION, fileName: "counts.tsv" }, ctx);
    expect(out).toEqual({ outputs: [{ id: "d9", name: "counts.tsv", hid: 4 }], jobs: [{ id: "j9", state: "new" }] });
    expect(seen.map(({ method, url }) => `${method} ${url}`)).toEqual([
      `HEAD ${ROUTE}${SESSION}`,
      `POST ${BASE}/api/tools/fetch`,
    ]);
    expect(JSON.parse(seen[1]!.body)).toEqual({
      history_id: "h1",
      targets: [
        {
          destination: { type: "hdas" },
          elements: [
            { src: "files", ext: "auto", dbkey: "?", to_posix_lines: true, space_to_tab: false, name: "counts.tsv" },
          ],
        },
      ],
      "files_0|file_data": { session_id: SESSION, name: "counts.tsv" },
      auto_decompress: false,
    });
    expect(finishFileUploadOp.project!(out, { historyId: "h1", sessionId: SESSION, fileName: "counts.tsv" })).toEqual({
      message: "Galaxy is adding counts.tsv to history h1 (1 job(s)).",
    });
  });

  it("works for a Galaxy served under a path", async () => {
    const base = "https://example.org/galaxy";
    const route = `${base}/api/upload/resumable_upload/`;
    const { ctx, seen } = galaxy(
      (request) => (request.method === "POST" && request.url === route ? created(`${route}${SESSION}`)() : whole(request)),
      `${base}/`,
    );
    const opened = await startFileUpload({ fileName: "counts.tsv", size: 12 }, ctx);
    expect(opened.upload_url).toBe(`${route}${SESSION}`);
    await finishFileUpload({ historyId: "h1", sessionId: opened.session_id, fileName: "counts.tsv" }, ctx);
    expect(seen.map(({ method, url }) => `${method} ${url}`)).toEqual([
      `POST ${route}`,
      `HEAD ${route}${SESSION}`,
      `POST ${base}/api/tools/fetch`,
    ]);
  });

  it.each([
    ["https://example.org/sub/?key=demo#frag", "https://example.org/sub/api/upload/resumable_upload/"],
    ["https://example.org/team//.", "https://example.org/team//api/upload/resumable_upload/"],
    ["https://example.org/sub//?key=demo#frag", "https://example.org/sub/api/upload/resumable_upload/"],
  ])("opens and checks the upload on the route it hands back, for %s", async (base, route) => {
    const { ctx, seen } = galaxy(
      (request) => (request.method === "POST" && request.url === route ? created(`${route}${SESSION}`)() : whole(request)),
      base,
    );
    const opened = await startFileUpload({ fileName: "counts.tsv", size: 12 }, ctx);
    expect(opened.upload_url).toBe(`${route}${SESSION}`);
    await finishFileUpload({ historyId: "h1", sessionId: opened.session_id, fileName: "counts.tsv" }, ctx);
    expect(seen.map(({ method, url }) => `${method} ${url}`)).toEqual([
      `POST ${route}`,
      `HEAD ${route}${SESSION}`,
      `POST ${route.replace("upload/resumable_upload/", "tools/fetch")}`,
    ]);
  });

  it("creates nothing from a partial upload", async () => {
    const { ctx, seen } = galaxy(() => new Response(null, { headers: { "upload-offset": "5", "upload-length": "12" } }));
    await expect(finishFileUpload({ historyId: "h1", sessionId: SESSION, fileName: "counts.tsv" }, ctx)).rejects.toThrow(
      "The upload is incomplete: Galaxy has 5 of 12 bytes. Send the rest to upload_url from that offset, then call " +
        "finish_file_upload again. No dataset was created.",
    );
    expect(seen.map(({ method }) => method)).toEqual(["HEAD"]);
  });

  it("says when Galaxy no longer has the upload", async () => {
    const { ctx } = galaxy(() => new Response(null, { status: 404 }));
    const gone = finishFileUpload({ historyId: "h1", sessionId: SESSION, fileName: "counts.tsv" }, ctx);
    await expect(gone).rejects.toBeInstanceOf(GalaxyNotFoundError);
    await expect(gone).rejects.toThrow(/no upload with this session_id/);
  });

  it("says a refused key is an authentication failure", async () => {
    // Galaxy's tus route opens and checks an upload without the key; the fetch is where it is refused.
    const { ctx } = galaxy((request) =>
      request.method === "HEAD"
        ? whole(request)
        : Response.json({ err_msg: "Provided API key is not valid.", err_code: 401001 }, { status: 401 }),
    );
    const refused = finishFileUpload({ historyId: "h1", sessionId: SESSION, fileName: "counts.tsv" }, ctx);
    await expect(refused).rejects.toBeInstanceOf(GalaxyAuthError);
    await expect(refused).rejects.toThrow("Provided API key is not valid.");
  });

  it.each(["../../histories", `${SESSION}?x=1`, "", "a/b"])(
    "refuses a session id that could address something else: %j",
    async (sessionId) => {
      const { ctx, seen } = galaxy(whole);
      await expect(finishFileUpload({ historyId: "h1", sessionId, fileName: "counts.tsv" }, ctx)).rejects.toThrow(
        "session_id must be the session_id start_file_upload returned. Nothing was sent to Galaxy.",
      );
      expect(seen).toHaveLength(0);
    },
  );
});
