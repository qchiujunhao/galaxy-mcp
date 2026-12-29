import { describe, expect, it } from "vitest";
import { DEFAULT_POLL, type GalaxyContext } from "../../src/context";
import { CREATE_DATASET_MAX_BYTES, createDataset } from "../../src/operations/create-dataset";
import { mockClient } from "../util/mock-client";

function galaxy() {
  const sent: FormData[] = [];
  const client = mockClient({
    POST: (path, init) => {
      expect(path).toBe("/api/tools/fetch");
      sent.push((init as { body: FormData }).body);
      return { data: { outputs: [{ id: "d1" }], jobs: [] }, response: { status: 200 } };
    },
  });
  return { sent, ctx: { client, poll: DEFAULT_POLL } as GalaxyContext };
}
const element = (form: FormData) => JSON.parse(String(form.get("targets")))[0].elements[0];
const part = async (form: FormData) => new Uint8Array(await (form.get("files_0|file_data") as Blob).arrayBuffer());

describe("create_dataset", () => {
  it("sends text as a file part, not inside the request's JSON", async () => {
    const { sent, ctx } = galaxy();
    const out = await createDataset({ historyId: "h1", name: "Genes é", content: "gene\tpadj\né\t0.1\n", fileType: "tabular" }, ctx);
    expect(out.outputs![0]!.id).toBe("d1");
    expect(sent[0]!.get("history_id")).toBe("h1");
    expect(element(sent[0]!)).toEqual({ src: "files", name: "Genes é", ext: "tabular", to_posix_lines: true });
    expect(new TextDecoder().decode(await part(sent[0]!))).toBe("gene\tpadj\né\t0.1\n");
  });

  it("sends base64 as the bytes it stands for, unaltered", async () => {
    const { sent, ctx } = galaxy();
    await createDataset({ historyId: "h1", name: "Volcano", contentBase64: "iVBORw0KGgr/", fileType: "png" }, ctx);
    expect(element(sent[0]!)).toMatchObject({ ext: "png", to_posix_lines: false });
    expect([...(await part(sent[0]!))]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff]);
  });

  it.each([
    [{}, "give either content or content_base64"],
    [{ content: "a", contentBase64: "YQ==" }, "give either content or content_base64"],
    [{ contentBase64: "data:image/png;base64,YQ==" }, "is not plain base64"],
    [{ contentBase64: "A===" }, "is not plain base64"],
    [{ contentBase64: "A".repeat(6_000_000) }, "is 4500000 bytes and the limit is 2000000"],
    [{ content: "" }, "the content is empty"],
    [{ content: "é".repeat(CREATE_DATASET_MAX_BYTES / 2 + 1) }, "the limit is 2000000"],
  ])("refuses before asking Galaxy (%#)", async (given, why) => {
    const { sent, ctx } = galaxy();
    await expect(createDataset({ historyId: "h1", name: "n", ...given }, ctx)).rejects.toThrow(why);
    expect(sent).toHaveLength(0);
  });
});
