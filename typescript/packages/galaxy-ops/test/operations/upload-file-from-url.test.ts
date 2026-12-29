import { describe, it, expect, vi, beforeEach } from "vitest";
import { uploadFileFromUrl, uploadFileFromUrlOp } from "../../src/operations/upload-file-from-url";
import { mockClient } from "../util/mock-client";
import { DEFAULT_POLL } from "../../src/context";
import type { GalaxyContext } from "../../src/context";

const ctxWith = (client: any): GalaxyContext => ({ client, poll: DEFAULT_POLL });

describe("upload_file_from_url", () => {
  let capturedBody: unknown;

  beforeEach(() => {
    capturedBody = undefined;
  });

  it("(a) posts correct body with defaults", async () => {
    const client = mockClient({
      POST: (_path, init) => {
        capturedBody = (init as any)?.body;
        return { data: { outputs: [{ id: "ds1" }], jobs: [{ id: "j1" }] }, response: { status: 200 } };
      },
    });
    const out = await uploadFileFromUrl(
      { url: "https://example.com/data.fasta", historyId: "hist1" },
      ctxWith(client),
    );
    expect(out.outputs).toHaveLength(1);

    const body = capturedBody as Record<string, unknown>;
    expect(body["tool_id"]).toBe("upload1");
    expect(body["history_id"]).toBe("hist1");
    expect(body["files_0|url_paste"]).toBe("https://example.com/data.fasta");

    const inputs = body["inputs"] as Record<string, unknown>;
    expect(inputs["file_type"]).toBe("auto");
    expect(inputs["dbkey"]).toBe("?");
    expect(inputs["files_0|type"]).toBe("upload_dataset");
    // fileName not provided -> files_0|NAME must be absent
    expect("files_0|NAME" in inputs).toBe(false);
  });

  it("(b) respects fileType and dbkey overrides", async () => {
    const client = mockClient({
      POST: (_path, init) => {
        capturedBody = (init as any)?.body;
        return { data: { outputs: [], jobs: [] }, response: { status: 200 } };
      },
    });
    await uploadFileFromUrl(
      { url: "https://example.com/ref.fa", fileType: "fasta", dbkey: "hg38" },
      ctxWith(client),
    );
    const body = capturedBody as Record<string, unknown>;
    const inputs = body["inputs"] as Record<string, unknown>;
    expect(inputs["file_type"]).toBe("fasta");
    expect(inputs["dbkey"]).toBe("hg38");
  });

  it("(c) includes files_0|NAME only when fileName is given", async () => {
    const client = mockClient({
      POST: (_path, init) => {
        capturedBody = (init as any)?.body;
        return { data: { outputs: [], jobs: [] }, response: { status: 200 } };
      },
    });
    await uploadFileFromUrl(
      { url: "https://example.com/mystery.bin", fileName: "named.tsv" },
      ctxWith(client),
    );
    const body = capturedBody as Record<string, unknown>;
    const inputs = body["inputs"] as Record<string, unknown>;
    expect(inputs["files_0|NAME"]).toBe("named.tsv");
    // history_id omitted
    expect("history_id" in body).toBe(false);
  });

  it("sends a base64 data: URL as the bytes it stands for, in the form's file field", async () => {
    const client = mockClient({
      POST: (_path, init) => {
        capturedBody = (init as any)?.body;
        return { data: { outputs: [{ id: "ds1" }], jobs: [] }, response: { status: 200 } };
      },
    });
    await uploadFileFromUrl(
      { url: " data:image/png;base64,iVBORw0KGgr/", historyId: "h1", fileType: "png", fileName: "Volcano" },
      ctxWith(client),
    );
    const form = capturedBody as FormData;
    expect(form.get("history_id")).toBe("h1");
    expect(JSON.parse(String(form.get("inputs")))).toMatchObject({ file_type: "png", "files_0|NAME": "Volcano" });
    const bytes = new Uint8Array(await (form.get("files_0|file_data") as Blob).arrayBuffer());
    expect([...bytes]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff]);
  });

  it.each(["data:image/png;base64,", "data:image/png;base64,A===", "data:image/png;base64,YWJj\nYWJj", "data:image/svg+xml,%3Csvg/%3E", "data:text/csv;charset=utf-8,a"])(
    "refuses %j before asking Galaxy",
    async (url) => {
      await expect(uploadFileFromUrl({ url }, ctxWith(mockClient({})))).rejects.toThrow("is not valid base64");
    },
  );

  it.each(["gene\tpadj\ng1\t0.1\n", "data:\n  a: 1\n"])("sends the text %j as it is", async (url) => {
    const client = mockClient({
      POST: (_path, init) => {
        capturedBody = (init as any)?.body;
        return { data: { outputs: [], jobs: [] }, response: { status: 200 } };
      },
    });
    await uploadFileFromUrl({ url }, ctxWith(client));
    expect((capturedBody as Record<string, unknown>)["files_0|url_paste"]).toBe(url);
  });

  it("(d) project() message references historyId", () => {
    const meta = uploadFileFromUrlOp.project!({}, { url: "https://x.com/f.fa", historyId: "h42" });
    expect(meta.message).toContain("h42");
  });

  it("(e) project() message uses '(default)' when historyId absent", () => {
    const meta = uploadFileFromUrlOp.project!({}, { url: "https://x.com/f.fa" });
    expect(meta.message).toContain("(default)");
  });
});
