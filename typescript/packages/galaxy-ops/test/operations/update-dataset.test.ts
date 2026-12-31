import { describe, expect, it } from "vitest";
import { DEFAULT_POLL, type GalaxyContext } from "../../src/context";
import { updateDataset, updateDatasetOp } from "../../src/operations/update-dataset";
import { mockClient } from "../util/mock-client";

const before = {
  id: "d1", hid: 1, name: "data 1", history_id: "b1", state: "ok", deleted: false, purged: false, peek: "x",
};

/** A Galaxy holding one dataset, and the changes it was sent. */
function galaxyWith(dataset: typeof before) {
  const sent: { path: string; body: unknown }[] = [];
  const client = mockClient({
    GET: () => ({ data: dataset }),
    PUT: (path, init) => {
      sent.push({ path, body: init.body });
      return { data: { ...dataset, ...init.body } };
    },
  });
  return { sent, ctx: { client, poll: DEFAULT_POLL } as GalaxyContext };
}

describe("update_dataset", () => {
  it("is a write that may delete", () => {
    expect(updateDatasetOp.readOnly).toBe(false);
    expect(updateDatasetOp.destructive).toBe(true);
  });

  it("sends only the fields given, to the dataset's own history", async () => {
    const { sent, ctx } = galaxyWith(before);
    const out = await updateDataset({ datasetId: "d1", name: "new", deleted: null }, ctx);
    expect(sent).toEqual([{ path: "/api/histories/b1/contents/d1", body: { name: "new" } }]);
    expect(out).toEqual({
      id: "d1", hid: 1, name: "new", history_id: "b1", state: "ok", deleted: false, purged: false,
    });
  });

  it("sends no change when asked to restore a purged dataset, and can still rename it", async () => {
    const { sent, ctx } = galaxyWith({ ...before, deleted: true, purged: true });
    await expect(updateDataset({ datasetId: "d1", name: "n", deleted: false }, ctx)).rejects.toThrow("was purged");
    expect(sent).toEqual([]);
    await updateDataset({ datasetId: "d1", name: "n" }, ctx);
    expect(sent).toHaveLength(1);
  });
});
