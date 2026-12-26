import { z } from "zod";
import type { GetJson } from "../bindings";
import type { GalaxyContext } from "../context";
import { GalaxyValidationError, httpError } from "../errors";
import { pyGet, pyStr } from "../python-values";
import { envelopeFact, readFact, recordFact } from "./envelope-facts";
import { register, runOperation } from "./registry";
import type { AnyOperation, InputOf, Operation } from "./types";

export type CollectionDetail = GetJson<"/api/dataset_collections/{hdca_id}">;

// Python's default, and like there it applies whether or not the caller asked.
const MAX_ELEMENTS = 100;

const input = {
  collectionId: z.string().describe("Encoded HDCA (history dataset collection) id"),
  maxElements: z
    .number()
    .int()
    .default(MAX_ELEMENTS)
    .describe(
      `Truncate the elements list to N (default ${MAX_ELEMENTS}). In a nested collection each dataset counts as one`,
    ),
};
type In = { collectionId: string; maxElements?: number };

/**
 * How many rows the collection had before the list was cut.
 *
 * The envelope says whether it was cut, and the only way to know is to have seen
 * the untruncated list -- which run() no longer returns, because truncating is
 * what it is for. So the number travels beside the call, like list_pages' total.
 */
const rawElementCount = envelopeFact<number>("get_collection_details.raw_element_count");

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

type Row = { path: unknown[]; element: Record<string, unknown> };

/**
 * Every element that holds no further elements, with the identifiers that lead to it.
 *
 * Galaxy sends an inner collection's elements inside it, however deep it is nested. An
 * inner collection with none stays as an element, so that it does not go missing.
 */
function collectionRows(elements: unknown[], outer: unknown[] = []): Row[] {
  return elements.flatMap((item) => {
    const element = asRecord(item);
    const path = [...outer, pyGet(element, "element_identifier", "")];
    const inner = asRecord(element["object"])["elements"];
    return Array.isArray(inner) && inner.length > 0 ? collectionRows(inner, path) : [{ path, element }];
  });
}

/**
 * One row, normalized the way the other server normalizes it.
 *
 * `index` is counted from the head of the list that is being RETURNED.
 */
function normalizeRow({ path, element: e }: Row, index: number, nested: boolean): Record<string, unknown> {
  const object = asRecord(pyGet(e, "object", {}));
  return {
    element_index: index,
    element_identifier: pyGet(e, "element_identifier", ""),
    element_type: pyGet(e, "element_type", ""),
    object_id: pyGet(object, "id", ""),
    name: pyGet(object, "name", ""),
    state: pyGet(object, "state", ""),
    // Galaxy names a dataset's extension file_ext; the envelope keeps its own name.
    extension: pyGet(object, "file_ext", ""),
    file_size: pyGet(object, "file_size", null),
    ...(nested ? { identifier_path: path } : {}),
  };
}

/** The sentence the other server puts on every answer, word for word. */
const ELEMENTS_NOTE =
  "Use get_dataset_details(object_id) to get full details " +
  "for individual datasets in this collection.";

/** And what it adds for a nested collection. */
const NESTED_NOTE =
  " Each row is a dataset inside the nested collections, and identifier_path " +
  "leads to it, outermost first. A dataset_collection row is an inner collection " +
  "with no elements, not a dataset.";

async function run(i: In, ctx: GalaxyContext): Promise<CollectionDetail> {
  const max = i.maxElements ?? MAX_ELEMENTS;
  if (max < 0) throw new GalaxyValidationError(`max_elements must be 0 or greater (got ${max})`);
  const { data, error, response } = await ctx.client.GET("/api/dataset_collections/{hdca_id}", {
    params: { path: { hdca_id: i.collectionId } },
  });
  if (error || !data) throw httpError(response, error);
  // Always truncated, as on the Python side: a collection can hold thousands of
  // elements and a caller that did not ask for a limit is not asking for all of them.
  // Every element gives at least one row, so the first `max` hold all the rows project() shows.
  const d = data as { elements?: unknown[] };
  if (Array.isArray(d.elements)) {
    recordFact(ctx, rawElementCount, collectionRows(d.elements).length);
    d.elements = d.elements.slice(0, max);
  } else {
    recordFact(ctx, rawElementCount, 0);
  }
  return data as CollectionDetail;
}

export const getCollectionDetailsOp: Operation<typeof input, CollectionDetail> = {
  name: "get_collection_details",
  domain: "collections",
  summary:
    "Show a dataset collection by id, with its elements (optionally truncated). " +
    "A nested collection is listed as one row per dataset, with the identifiers that lead to it. " +
    "An empty object_id is a dataset Galaxy has not created yet.",
  input,
  run,
  // The other server does not hand Galaxy's record back: it names the id that was
  // asked for, states the content type, keeps six fields of the collection itself
  // and gives one row per dataset, then says whether the list was cut and which tool
  // opens one of them. run() still returns the record, with the elements truncated,
  // which is what a library caller destructures.
  project: (c, i, facts) => {
    const record = asRecord(c);
    const elements = Array.isArray(record["elements"]) ? (record["elements"] as unknown[]) : [];
    const max = i.maxElements ?? MAX_ELEMENTS;
    const rows = collectionRows(elements);
    const raw = readFact(facts, rawElementCount) ?? rows.length;
    const collection = {
      id: pyGet(record, "id", null),
      name: pyGet(record, "name", null),
      collection_type: pyGet(record, "collection_type", null),
      element_count: pyGet(record, "element_count", 0),
      populated: pyGet(record, "populated", true),
      // Galaxy names the collection's state populated_state.
      state: pyGet(record, "populated_state", "unknown"),
    };
    const nested = String(collection.collection_type).includes(":");
    const shown = rows.slice(0, max).map((row, index) => normalizeRow(row, index, nested));
    const cut = raw > max;
    const cutNote = cut ? ` Showing ${shown.length} of ${raw} rows; raise max_elements to see the rest.` : "";
    return {
      data: {
        collection_id: i.collectionId,
        history_content_type: "dataset_collection",
        collection,
        elements: shown,
        elements_truncated: cut,
        note: nested ? ELEMENTS_NOTE + NESTED_NOTE + cutNote : ELEMENTS_NOTE,
      },
      // Read off the NORMALISED record, as the other server's sentence is
      // (server.py, get_collection_details): its `name` key is always there, so the
      // id it names as a fallback is unreachable and a collection Galaxy states no
      // name for is announced as `None`.
      message: `Retrieved collection '${pyStr(pyGet(collection, "name", i.collectionId))}'`,
      // The count is the rows actually returned -- after the truncation above --
      // which is what the other surface counts too.
      count: shown.length,
    };
  },
  // server.py, get_collection_details.
  failure: {
    shape: "bioblend-get",
    action: "Get collection details",
    context: (i) => ({ collection_id: i.collectionId }),
    sentence: (_text, status, i) =>
      status === 404
        ? `Collection ID '${i.collectionId}' not found. ` +
          "Make sure the collection exists and you have permission to view it."
        : undefined,
  },
};

register(getCollectionDetailsOp as AnyOperation);

// A library caller may leave the defaulted arguments out; run() applies the same
// values the schema declares for the parsed surface path.
export const getCollectionDetails = (i: In, ctx: GalaxyContext) =>
  runOperation(getCollectionDetailsOp, i as InputOf<typeof input>, ctx);
