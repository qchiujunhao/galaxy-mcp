import { describe, it, expect } from "vitest";
import { getCollectionDetailsOp, getCollectionDetails } from "../../src/operations/get-collection-details";
import { runWithEnvelope } from "../../src/operations/registry";
import { mockClient } from "../util/mock-client";
import { DEFAULT_POLL } from "../../src/context";
import type { GalaxyContext } from "../../src/context";

const ctxWith = (client: any): GalaxyContext => ({ client, poll: DEFAULT_POLL });

describe("get_collection_details", () => {
  it("shows a collection by hdca id and truncates elements", async () => {
    const client = mockClient({
      GET: (path, init) => {
        expect(path).toBe("/api/dataset_collections/{hdca_id}");
        expect(init.params.path.hdca_id).toBe("c1");
        return { data: { id: "c1", elements: [{ e: 1 }, { e: 2 }, { e: 3 }] }, response: { status: 200 } };
      },
    });
    const out = await getCollectionDetails({ collectionId: "c1", maxElements: 2 }, ctxWith(client));
    expect((out as any).elements.length).toBe(2);
  });

  const serving = (record: unknown) =>
    mockClient({ GET: () => ({ data: record, response: { status: 200 } }) });

  const NOTE =
    "Use get_dataset_details(object_id) to get full details " +
    "for individual datasets in this collection.";

  const envelope = (record: unknown, input: Record<string, unknown>) =>
    runWithEnvelope(getCollectionDetailsOp as never, input as never, ctxWith(serving(record)));

  /**
   * Every default at once. `dict.get(key, fallback)` substitutes for an ABSENT key
   * only, and the six fields of the collection do not share one fallback -- id, name
   * and collection_type go to null, element_count to 0, populated to true, state to
   * "unknown" -- so a reply that omits all of them is the only thing that says which
   * is which.
   */
  it("fills each missing field with its own default, not one shared blank", async () => {
    const r = await envelope({ elements: [{ element_identifier: "lonely", object: {} }] }, {
      collectionId: "c9",
    });
    expect(r.data).toEqual({
      collection_id: "c9",
      history_content_type: "dataset_collection",
      collection: {
        id: null,
        name: null,
        collection_type: null,
        element_count: 0,
        populated: true,
        state: "unknown",
      },
      elements: [
        {
          element_index: 0,
          element_identifier: "lonely",
          element_type: "",
          object_id: "",
          name: "",
          state: "",
          extension: "",
          file_size: null,
        },
      ],
      elements_truncated: false,
      note: NOTE,
    });
    expect(r.count).toBe(1);
  });

  /** A null Galaxy sent is a value, so the fallback must not eat it. */
  it("keeps a field Galaxy sent as null", async () => {
    const r = await envelope({ id: "c1", name: null, element_count: null, elements: [] }, {
      collectionId: "c1",
    });
    expect((r.data as any).collection).toMatchObject({ name: null, element_count: null });
  });

  it("says the list was cut, and counts only what it returned", async () => {
    const elements = Array.from({ length: 5 }, (_, k) => ({
      element_identifier: `s${k}`,
      element_type: "hda",
      object: { id: `d${k}`, name: `s${k}.txt`, state: "ok", file_ext: "txt", file_size: 7 },
    }));
    const cut = await envelope({ id: "c1", elements }, { collectionId: "c1", maxElements: 2 });
    expect((cut.data as any).elements_truncated).toBe(true);
    expect((cut.data as any).elements).toHaveLength(2);
    expect((cut.data as any).elements[1].element_index).toBe(1);
    expect((cut.data as any).elements[1].extension).toBe("txt");
    expect(cut.count).toBe(2);

    const whole = await envelope({ id: "c1", elements }, { collectionId: "c1", maxElements: 5 });
    expect((whole.data as any).elements_truncated).toBe(false);
    expect(whole.count).toBe(5);
  });

  /** Galaxy sends populated_state and file_ext, never state and extension, at these levels. */
  it("reads the collection state and element extension from Galaxy's own keys", async () => {
    const r = await envelope(
      {
        id: "c1",
        populated_state: "ok",
        elements: [
          { element_identifier: "a", element_type: "hda", object: { id: "d1", state: "ok", file_ext: "txt" } },
        ],
      },
      { collectionId: "c1" },
    );
    expect((r.data as any).collection.state).toBe("ok");
    expect((r.data as any).elements[0]).toMatchObject({ state: "ok", extension: "txt" });
  });

  const dataset = (id: string) => ({ id, name: `${id}.fastq`, state: "ok", file_ext: "fastqsanger" });
  const pair = (id: string, forward: unknown, reverse: unknown) => ({
    id,
    model_class: "DatasetCollection",
    collection_type: "paired",
    element_count: 2,
    elements: [
      { element_identifier: "forward", element_type: "hda", object: forward },
      { element_identifier: "reverse", element_type: reverse ? "hda" : null, object: reverse },
    ],
  });
  const sample = (name: string, object: unknown) => ({
    element_identifier: name,
    element_type: "dataset_collection",
    object,
  });
  const pairs = () => ({
    id: "c1",
    collection_type: "list:paired",
    element_count: 3,
    elements: [
      sample("s1", pair("dc1", dataset("f1"), dataset("r1"))),
      // Galaxy sends a null object until it has created the dataset.
      sample("s2", pair("dc2", dataset("f2"), null)),
      sample("s3", { id: "dc3", collection_type: "paired", element_count: 0, elements: [] }),
    ],
  });
  const paths = (data: unknown) => (data as any).elements.map((row: any) => [row.identifier_path, row.object_id]);

  /** A row names a dataset, not the inner collection that holds it. */
  it("lists the datasets of a nested collection", async () => {
    const r = await envelope(pairs(), { collectionId: "c1" });
    expect(paths(r.data)).toEqual([
      [["s1", "forward"], "f1"],
      [["s1", "reverse"], "r1"],
      [["s2", "forward"], "f2"],
      [["s2", "reverse"], ""],
      [["s3"], "dc3"],
    ]);
    expect((r.data as any).elements.map((row: any) => row.element_index)).toEqual([0, 1, 2, 3, 4]);
    expect((r.data as any).elements[4].element_type).toBe("dataset_collection");
    expect((r.data as any).elements_truncated).toBe(false);
    expect((r.data as any).note).not.toContain("Showing");
    expect(r.count).toBe(5);
  });

  it("reads any depth", async () => {
    const inner = { id: "dc9", collection_type: "list:paired", elements: pairs().elements.slice(0, 1) };
    const r = await envelope(
      { id: "c1", collection_type: "list:list:paired", elements: [sample("tumor", inner)] },
      { collectionId: "c1" },
    );
    expect(paths(r.data)).toEqual([
      [["tumor", "s1", "forward"], "f1"],
      [["tumor", "s1", "reverse"], "r1"],
    ]);
  });

  /** run() keeps whole elements, so the total has to survive its cut. */
  it("counts datasets against maxElements, and says how many there are", async () => {
    const r = await envelope(pairs(), { collectionId: "c1", maxElements: 1 });
    expect(paths(r.data)).toEqual([[["s1", "forward"], "f1"]]);
    expect((r.data as any).elements_truncated).toBe(true);
    expect((r.data as any).note).toContain("Showing 1 of 5 rows; raise max_elements");
    expect(r.count).toBe(1);
  });

  it("refuses a negative maxElements before Galaxy is asked", async () => {
    const client = mockClient({
      GET: () => {
        throw new Error("Galaxy was asked");
      },
    });
    await expect(getCollectionDetails({ collectionId: "c1", maxElements: -1 }, ctxWith(client))).rejects.toThrow(
      "max_elements must be 0 or greater (got -1)",
    );
  });

  /** The wrapper is the wire's; run() still answers with Galaxy's record. */
  it("leaves the library shape alone", async () => {
    const record = { id: "c1", name: "n", elements: [{ element_identifier: "a" }] };
    const out = await getCollectionDetails({ collectionId: "c1" }, ctxWith(serving(record)));
    expect(out).toEqual(record);
  });
});
