/**
 * Purpose notes: the annotation run_tool's and create_history's purpose writes, and
 * update_purpose, which rewrites only the notes these tools wrote.
 */
import { describe, it, expect } from "vitest";
import {
  purposeGiven,
  purposeNote,
  saveRunPurpose,
  updatePurpose,
  updatePurposeOp,
} from "../../src/operations/purpose";
import { GalaxyAuthError, GalaxyNotFoundError, GalaxyValidationError } from "../../src/errors";
import { mockClient } from "../util/mock-client";
import { DEFAULT_POLL } from "../../src/context";
import type { GalaxyContext } from "../../src/context";

const ctxWith = (client: any): GalaxyContext => ({
  client,
  poll: DEFAULT_POLL,
});
const NOTE = "AI assistant: Check read quality";

describe("purposeNote", () => {
  it("takes an empty optional purpose as none, and still refuses one update_purpose needs", () => {
    expect(purposeNote("  ", 300, { optional: true })).toBeNull();
    expect(purposeGiven("  ")).toBe(false);
    expect(() => purposeNote("  ", 300)).toThrow(GalaxyValidationError);
  });

  it("strips the purpose and marks it as the assistant's", () => {
    expect(purposeNote("  Check read quality \n", 300)).toBe(NOTE);
    expect(purposeNote(null, 300)).toBeNull();
    expect(purposeNote(undefined, 300)).toBeNull();
  });

  it("counts code points, as Python's len does", () => {
    expect(purposeNote("🧬".repeat(300), 300)).toBe(`AI assistant: ${"🧬".repeat(300)}`);
  });

  const notOneParagraph = ["", "   ", "two\nlines", "tab\there", "two\u2028lines", "two\u2029paragraphs", "x".repeat(301)];
  it.each(notOneParagraph)("refuses %j", (purpose) => {
    expect(() => purposeNote(purpose, 300)).toThrow(
      new GalaxyValidationError(
        "purpose must be one paragraph of 1 to 300 characters, without line breaks. " + "Nothing was sent to Galaxy.",
      ),
    );
  });
});

describe("saveRunPurpose", () => {
  // A FastQC run mapped over a one-sample list: two datasets and the two collections that
  // gather them. FastQC has no collection output of its own.
  const MAPPED_FASTQC = {
    outputs: [{ id: "d1" }, { id: "d2" }, { id: "d1" }, { name: "no id" }],
    output_collections: [],
    implicit_collections: [{ id: "c1" }, { id: "c2" }, { id: "c1" }],
  };
  const kept = (ids: string[]) => ids.map((id) => ({ id, annotation: NOTE }));

  /** Galaxy's replies: the batch echoes each dataset; a collection echoes from 27.0 and says {} before. */
  const galaxy = (collectionsKeep: boolean, puts: [string, unknown, unknown][] = []) =>
    mockClient({
      PUT: (path, init) => {
        puts.push([path, init?.params?.query, init?.body]);
        if (path === "/api/histories/h1/contents") {
          const items = (init?.body as { items: { id: string }[] }).items;
          return {
            data: kept(items.map((item) => item.id)),
            response: { status: 200 },
          };
        }
        return {
          data: collectionsKeep ? { annotation: NOTE } : {},
          response: { status: 200 },
        };
      },
    });

  it("before 27.0, only the datasets keep the purpose", async () => {
    const puts: [string, unknown, unknown][] = [];
    const saved = await saveRunPurpose(ctxWith(galaxy(false, puts)), "h1", MAPPED_FASTQC, NOTE);
    expect(puts).toEqual([
      [
        "/api/histories/h1/contents",
        { keys: "id,annotation" },
        {
          items: [
            { history_content_type: "dataset", id: "d1" },
            { history_content_type: "dataset", id: "d2" },
          ],
          annotation: NOTE,
        },
      ],
      ["/api/histories/h1/contents/dataset_collections/c1", undefined, { annotation: NOTE }],
      ["/api/histories/h1/contents/dataset_collections/c2", undefined, { annotation: NOTE }],
    ]);
    expect(saved).toBe(2);
  });

  it("from 27.0, the collections keep it too", async () => {
    expect(await saveRunPurpose(ctxWith(galaxy(true)), "h1", MAPPED_FASTQC, NOTE)).toBe(4);
  });

  it("reaches every dataset in one request, and a failed purpose is not a failed run", async () => {
    const outputs = Array.from({ length: 150 }, (_, n) => ({ id: `d${n}` }));
    const puts: [string, unknown, unknown][] = [];
    expect(await saveRunPurpose(ctxWith(galaxy(true, puts)), "h1", { outputs }, NOTE)).toBe(150);
    expect(puts).toHaveLength(1);
    const refused = mockClient({
      PUT: () => ({ error: "no", response: { status: 403 } }),
    });
    expect(await saveRunPurpose(ctxWith(refused), "h1", { outputs }, NOTE)).toBe(0);
  });
});

describe("update_purpose", () => {
  it("is a write op on histories", () => {
    expect(updatePurposeOp.readOnly).toBe(false);
    expect(updatePurposeOp.domain).toBe("histories");
  });

  it("rewrites the history's own note when these tools wrote it", async () => {
    const puts: [string, unknown][] = [];
    const client = mockClient({
      GET: () => ({
        data: { id: "h1", annotation: "AI assistant: old plan" },
        response: { status: 200 },
      }),
      PUT: (path, init) => {
        puts.push([path.replace("{history_id}", init?.params?.path?.history_id), init?.body]);
        return { data: { id: "h1" }, response: { status: 200 } };
      },
    });
    const out = await updatePurpose({ historyId: "h1", purpose: "Found 3 variants" }, ctxWith(client));
    expect(puts).toEqual([["/api/histories/h1", { annotation: "AI assistant: Found 3 variants" }]]);
    expect(out).toEqual({
      updated: [{ src: "history", id: "h1" }],
      unchanged: [],
    });
  });

  it("leaves a person's note and says why for each dataset it did not write", async () => {
    const puts: string[] = [];
    const client = mockClient({
      GET: (path) => {
        if (path.endsWith("/d3")) return { error: { err_msg: "gone" }, response: { status: 404 } };
        const annotation = path.endsWith("/d1") ? null : "From the sequencing core";
        return { data: { annotation }, response: { status: 200 } };
      },
      PUT: (path) => {
        puts.push(path);
        return {
          data: { id: "d1", annotation: "AI assistant: Trimmed reads" },
          response: { status: 200 },
        };
      },
    });
    const out = await updatePurpose(
      {
        historyId: "h1",
        purpose: "Trimmed reads",
        datasetIds: ["d1", "d2", "d3", "d1"],
      },
      ctxWith(client),
    );
    expect(puts).toEqual(["/api/histories/h1/contents/d1"]);
    expect(out).toEqual({
      updated: [{ src: "hda", id: "d1" }],
      unchanged: [
        {
          src: "hda",
          id: "d2",
          reason: "Its annotation was not written by these tools.",
        },
        {
          src: "hda",
          id: "d3",
          reason: "Galaxy did not return the dataset in this history (HTTP 404).",
        },
      ],
    });
  });

  it("counts a dataset Galaxy did not change as unchanged", async () => {
    // Galaxy answers {} to the PUT for a dataset from another history.
    const client = mockClient({
      GET: () => ({ data: { annotation: null }, response: { status: 200 } }),
      PUT: (path) => ({
        data: path.endsWith("/d1") ? { id: "d1", annotation: "AI assistant: Trimmed reads" } : {},
        response: { status: 200 },
      }),
    });
    const out = await updatePurpose(
      { historyId: "h1", purpose: "Trimmed reads", datasetIds: ["d1", "d9"] },
      ctxWith(client),
    );
    expect(out).toEqual({
      updated: [{ src: "hda", id: "d1" }],
      unchanged: [{ src: "hda", id: "d9", reason: "It is not in this history." }],
    });
  });

  it("refuses when nothing was updated, with each reason", async () => {
    const client = mockClient({
      GET: () => ({ data: { annotation: "Mine" }, response: { status: 200 } }),
    });
    await expect(updatePurpose({ historyId: "h1", purpose: "x" }, ctxWith(client))).rejects.toThrow(
      "No purpose was updated. history h1: Its annotation was not written by these tools.",
    );
  });

  it("counts a collection only when Galaxy keeps its purpose, which it does from 27.0", async () => {
    const puts: string[] = [];
    const client = mockClient({
      GET: (_path, init) => {
        expect(init?.params?.query).toEqual({ view: "collection" });
        return { data: { annotation: null }, response: { status: 200 } };
      },
      PUT: (path) => {
        puts.push(path);
        return {
          data: path.endsWith("/c1") ? { annotation: "AI assistant: Trimmed reads" } : {},
          response: { status: 200 },
        };
      },
    });
    const out = await updatePurpose(
      {
        historyId: "h1",
        purpose: "Trimmed reads",
        collectionIds: ["c1", "c2"],
      },
      ctxWith(client),
    );
    expect(puts).toEqual([
      "/api/histories/h1/contents/dataset_collections/c1",
      "/api/histories/h1/contents/dataset_collections/c2",
    ]);
    expect(out).toEqual({
      updated: [{ src: "hdca", id: "c1" }],
      unchanged: [
        {
          src: "hdca",
          id: "c2",
          reason: "Galaxy did not keep it; a collection keeps one from Galaxy 27.0.",
        },
      ],
    });
  });

  it("says which of a dataset and a collection sharing an encoded id was updated", async () => {
    // Datasets and collections are numbered apart, so both can be encoded as "x1".
    const client = mockClient({
      GET: (path) => ({
        data: {
          annotation: path.includes("dataset_collections") ? "Mine" : null,
        },
        response: { status: 200 },
      }),
      PUT: () => ({ data: { id: "x1" }, response: { status: 200 } }),
    });
    const out = await updatePurpose(
      {
        historyId: "h1",
        purpose: "QC",
        datasetIds: ["x1"],
        collectionIds: ["x1"],
      },
      ctxWith(client),
    );
    expect(out).toEqual({
      updated: [{ src: "hda", id: "x1" }],
      unchanged: [
        {
          src: "hdca",
          id: "x1",
          reason: "Its annotation was not written by these tools.",
        },
      ],
    });
  });

  it("leaves an item another history holds, since Galaxy finds it by id alone", async () => {
    let wrote = false;
    const client = mockClient({
      GET: () => ({
        data: { history_id: "h2", annotation: null },
        response: { status: 200 },
      }),
      PUT: () => {
        wrote = true;
        return { data: {}, response: { status: 200 } };
      },
    });
    await expect(
      updatePurpose({ historyId: "h1", purpose: "Trimmed reads", collectionIds: ["c1"] }, ctxWith(client)),
    ).rejects.toThrow("No purpose was updated. hdca c1: It is not in this history.");
    expect(wrote).toBe(false);
  });

  it("takes 1000 characters for the history and 300 for a dataset or collection", async () => {
    const client = mockClient({});
    await expect(updatePurpose({ historyId: "h1", purpose: "x".repeat(1001) }, ctxWith(client))).rejects.toThrow(
      "1 to 1000 characters",
    );
    await expect(
      updatePurpose({ historyId: "h1", purpose: "x".repeat(301), datasetIds: ["d1"] }, ctxWith(client)),
    ).rejects.toThrow("1 to 300 characters");
  });

  it("lets Galaxy's refusal of the history through, as update_history does", async () => {
    const client = mockClient({
      GET: () => ({
        error: { err_msg: "History is not accessible by user" },
        response: { status: 403 },
      }),
    });
    await expect(updatePurpose({ historyId: "h1", purpose: "x" }, ctxWith(client))).rejects.toBeInstanceOf(
      GalaxyAuthError,
    );
  });

  it("keeps Galaxy's kind when every dataset failed in Galaxy, and is a validation failure otherwise", async () => {
    const missing = {
      error: { err_msg: "HistoryDatasetAssociation not found" },
      response: { status: 404 },
    };
    const allMissing = mockClient({ GET: () => missing });
    const both = updatePurpose({ historyId: "h1", purpose: "x", datasetIds: ["d1", "d2"] }, ctxWith(allMissing));
    await expect(both).rejects.toBeInstanceOf(GalaxyNotFoundError);
    await expect(both).rejects.toThrow(
      "No purpose was updated. hda d1: Galaxy did not return the dataset in this history (HTTP 404). " +
        "hda d2: Galaxy did not return the dataset in this history (HTTP 404).",
    );
    const mixed = mockClient({
      GET: (path) => (path.endsWith("/d1") ? missing : { data: { annotation: "Mine" }, response: { status: 200 } }),
    });
    await expect(
      updatePurpose({ historyId: "h1", purpose: "x", datasetIds: ["d1", "d2"] }, ctxWith(mixed)),
    ).rejects.toBeInstanceOf(GalaxyValidationError);
  });

  it("writes nothing where Galaxy did not return the annotation", async () => {
    const puts: string[] = [];
    const put = (path: string) => (puts.push(path), { data: { id: "d1" }, response: { status: 200 } });
    const history = mockClient({ GET: () => ({ data: { id: "h1" }, response: { status: 200 } }), PUT: put });
    await expect(updatePurpose({ historyId: "h1", purpose: "Found 3 variants" }, ctxWith(history))).rejects.toThrow(
      new GalaxyValidationError("No purpose was updated. history h1: Galaxy did not return its current annotation."),
    );
    const items = mockClient({
      GET: (path) => ({
        data: path.endsWith("/d1") ? { id: "d1", annotation: null } : { id: path.split("/").pop() },
        response: { status: 200 },
      }),
      PUT: put,
    });
    const out = await updatePurpose(
      { historyId: "h1", purpose: "QC", datasetIds: ["d1", "d2"], collectionIds: ["c1"] },
      ctxWith(items),
    );
    expect(puts).toEqual(["/api/histories/h1/contents/d1"]);
    expect(out).toEqual({
      updated: [{ src: "hda", id: "d1" }],
      unchanged: [
        { src: "hda", id: "d2", reason: "Galaxy did not return its current annotation." },
        {
          src: "hdca",
          id: "c1",
          reason: "Galaxy did not return its current annotation; a collection has one from Galaxy 27.0.",
        },
      ],
    });
  });

  it.each([
    ["", {}, "history_id must not be empty."],
    [" ", { datasetIds: ["d1"] }, "history_id must not be empty."],
    ["h1", { datasetIds: ["d1", ""] }, "dataset_ids and collection_ids must not hold an empty id."],
    ["h1", { collectionIds: [" "] }, "dataset_ids and collection_ids must not hold an empty id."],
  ])("refuses the empty id in %j %j before asking Galaxy", async (historyId, ids, sentence) => {
    let asked = false;
    const client = mockClient({
      GET: () => ((asked = true), { data: { annotation: null }, response: { status: 200 } }),
      PUT: () => ((asked = true), { data: {}, response: { status: 200 } }),
    });
    await expect(updatePurpose({ historyId, purpose: "x", ...ids }, ctxWith(client))).rejects.toThrow(
      new GalaxyValidationError(`${sentence} Nothing was sent to Galaxy.`),
    );
    expect(asked).toBe(false);
  });

  it.each([[[]], [Array.from({ length: 101 }, (_, n) => `d${n}`)]])(
    "refuses a dataset list that is empty or over 100 before asking Galaxy",
    async (datasetIds) => {
      const client = mockClient({});
      await expect(updatePurpose({ historyId: "h1", purpose: "x", datasetIds }, ctxWith(client))).rejects.toThrow(
        "dataset_ids and collection_ids must name 1 to 100 items together, or be left out to rewrite " +
          "the history's purpose. Nothing was sent to Galaxy.",
      );
    },
  );
});
