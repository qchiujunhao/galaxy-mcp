/**
 * Purpose notes: the annotation run_tool's and create_history's purpose writes, and
 * update_purpose, which rewrites only the notes these tools wrote.
 */
import { describe, it, expect } from "vitest";
import {
  MAX_PURPOSE_DATASETS,
  purposeNote,
  saveRunPurpose,
  updatePurpose,
  updatePurposeOp,
} from "../../src/operations/purpose";
import { GalaxyValidationError } from "../../src/errors";
import { mockClient } from "../util/mock-client";
import { DEFAULT_POLL } from "../../src/context";
import type { GalaxyContext } from "../../src/context";

const ctxWith = (client: any): GalaxyContext => ({ client, poll: DEFAULT_POLL });
const NOTE = "AI assistant: Check read quality";

describe("purposeNote", () => {
  it("strips the purpose and marks it as the assistant's", () => {
    expect(purposeNote("  Check read quality \n", 300)).toBe(NOTE);
    expect(purposeNote(null, 300)).toBeNull();
    expect(purposeNote(undefined, 300)).toBeNull();
  });

  it("counts code points, as Python's len does", () => {
    expect(purposeNote("🧬".repeat(300), 300)).toBe(`AI assistant: ${"🧬".repeat(300)}`);
  });

  it.each(["", "   ", "two\nlines", "tab\there", "x".repeat(301)])("refuses %j", (purpose) => {
    expect(() => purposeNote(purpose, 300)).toThrow(
      new GalaxyValidationError(
        "purpose must be one paragraph of 1 to 300 characters, without line breaks. " +
          "Nothing was sent to Galaxy.",
      ),
    );
  });
});

describe("saveRunPurpose", () => {
  it("annotates the datasets, then counts a collection only when Galaxy keeps the note", async () => {
    const puts: string[] = [];
    const client = mockClient({
      PUT: (path, init) => {
        puts.push(path);
        expect(init?.body).toEqual({ annotation: NOTE });
        if (path.endsWith("/c2")) return { data: {}, response: { status: 200 } };
        return { data: { annotation: NOTE }, response: { status: 200 } };
      },
    });
    const saved = await saveRunPurpose(
      ctxWith(client),
      "h1",
      {
        outputs: [{ id: "d1" }, { id: "d2" }, { id: "d1" }, { name: "no id" }],
        output_collections: [{ id: "c1" }],
        implicit_collections: [{ id: "c2" }, { id: "c1" }],
      },
      NOTE,
    );
    expect(puts).toEqual([
      "/api/histories/h1/contents/d1",
      "/api/histories/h1/contents/d2",
      "/api/histories/h1/contents/dataset_collections/c1",
      "/api/histories/h1/contents/dataset_collections/c2",
    ]);
    expect(saved).toBe(3);
  });

  it("caps the datasets annotated, and a failed note is not a failed run", async () => {
    let calls = 0;
    const client = mockClient({
      PUT: () => {
        calls += 1;
        return calls % 2
          ? { data: { annotation: NOTE }, response: { status: 200 } }
          : { error: "no", response: { status: 403 } };
      },
    });
    const outputs = Array.from({ length: 150 }, (_, n) => ({ id: `d${n}` }));
    const saved = await saveRunPurpose(ctxWith(client), "h1", { outputs }, NOTE);
    expect(calls).toBe(MAX_PURPOSE_DATASETS);
    expect(saved).toBe(MAX_PURPOSE_DATASETS / 2);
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
      GET: () => ({ data: { id: "h1", annotation: "AI assistant: old plan" }, response: { status: 200 } }),
      PUT: (path, init) => {
        puts.push([path.replace("{history_id}", init?.params?.path?.history_id), init?.body]);
        return { data: { id: "h1" }, response: { status: 200 } };
      },
    });
    const out = await updatePurpose({ historyId: "h1", purpose: "Found 3 variants" }, ctxWith(client));
    expect(puts).toEqual([["/api/histories/h1", { annotation: "AI assistant: Found 3 variants" }]]);
    expect(out).toEqual({ updated: ["h1"], unchanged: [] });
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
        return { data: { id: "d1", annotation: "AI assistant: Trimmed reads" }, response: { status: 200 } };
      },
    });
    const out = await updatePurpose(
      { historyId: "h1", purpose: "Trimmed reads", datasetIds: ["d1", "d2", "d3", "d1"] },
      ctxWith(client),
    );
    expect(puts).toEqual(["/api/histories/h1/contents/d1"]);
    expect(out).toEqual({
      updated: ["d1"],
      unchanged: [
        { id: "d2", reason: "Its note was not written by these tools." },
        { id: "d3", reason: "Galaxy did not return the dataset in this history." },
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
    expect(out).toEqual({ updated: ["d1"], unchanged: [{ id: "d9", reason: "It is not in this history." }] });
  });

  it("refuses when nothing was updated, with each reason", async () => {
    const client = mockClient({
      GET: () => ({ data: { annotation: "Mine" }, response: { status: 200 } }),
    });
    await expect(updatePurpose({ historyId: "h1", purpose: "x" }, ctxWith(client))).rejects.toThrow(
      "No note was updated. h1: Its note was not written by these tools.",
    );
  });

  it.each([[[]], [Array.from({ length: 101 }, (_, n) => `d${n}`)]])(
    "refuses a dataset list that is empty or over 100 before asking Galaxy",
    async (datasetIds) => {
      const client = mockClient({});
      await expect(
        updatePurpose({ historyId: "h1", purpose: "x", datasetIds }, ctxWith(client)),
      ).rejects.toThrow(
        "dataset_ids must name 1 to 100 datasets, or be left out to rewrite the history's note. " +
          "Nothing was sent to Galaxy.",
      );
    },
  );
});
