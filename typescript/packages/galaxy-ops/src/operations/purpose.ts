import { z } from "zod";
import type { GalaxyContext } from "../context";
import {
  GalaxyAuthError,
  GalaxyConnectionError,
  GalaxyError,
  GalaxyNotFoundError,
  GalaxyValidationError,
} from "../errors";
import { legacyGet, legacyPut } from "../legacy";
import { pyStrip } from "../python-str";
import { register, runOperation } from "./registry";
import { updateHistory } from "./update-history";
import type { AnyOperation, InputOf, Operation } from "./types";

/**
 * A purpose is why a run was submitted or what a history is for, saved as an annotation so
 * it stays next to the result in Galaxy. The prefix marks the notes these tools wrote, so
 * update_purpose rewrites only an empty annotation or one with the prefix. The checks and
 * sentences are the Python server's word for word (server.py, _purpose_note); change both.
 */
export const PURPOSE_NOTE_PREFIX = "AI assistant: ";
export const ITEM_PURPOSE_MAX_CHARS = 300;
export const HISTORY_PURPOSE_MAX_CHARS = 1000;
export const MAX_PURPOSE_ITEMS = 100;
// Control characters, and the line and paragraph separators, which also break a line.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTER = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;

/** The annotation a purpose is saved as, or null without one. Refused before sending. */
export function purposeNote(
  purpose: string | null | undefined,
  maxChars: number,
  { optional = false }: { optional?: boolean } = {},
): string | null {
  if (purpose == null || (optional && !purposeGiven(purpose))) return null;
  const text = pyStrip(purpose);
  // Code points, as Python's len counts them.
  const length = [...text].length;
  if (length === 0 || length > maxChars || CONTROL_CHARACTER.test(text)) {
    throw new GalaxyValidationError(
      `purpose must be one paragraph of 1 to ${maxChars} characters, without line breaks. ` +
        "Nothing was sent to Galaxy.",
    );
  }
  return PURPOSE_NOTE_PREFIX + text;
}

/** Whether an optional purpose, run_tool's or create_history's, was given: an empty one means none. */
export const purposeGiven = (purpose: string | null | undefined): boolean => purpose != null && pyStrip(purpose) !== "";

/** The ids of the records in one of a tool run reply's lists, in order, each once. */
function itemIds(items: unknown): string[] {
  const ids: string[] = [];
  for (const item of Array.isArray(items) ? items : []) {
    const id = item !== null && typeof item === "object" ? (item as { id?: unknown }).id : undefined;
    if (typeof id === "string" && id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

const contentsPath = (historyId: string, ...rest: string[]) =>
  ["/api/histories", historyId, "contents", ...rest].map((part, n) => (n ? encodeURIComponent(part) : part)).join("/");

/**
 * Annotate the outputs a run reply lists with its purpose; how many kept it.
 *
 * The datasets take one batch update, which also reaches a run mapped over hundreds of
 * elements; asked for keys=id,annotation, Galaxy answers with each dataset's annotation, so
 * only the ones that kept the purpose count. The batch reply never shows a collection's
 * annotation, so each output collection takes its own update and counts when Galaxy answers
 * with the annotation: Galaxy older than 27.0 drops it and answers {}. The datasets of a
 * collection Galaxy fills only when the job ends are not in the reply, and are not
 * annotated. A purpose that fails is never a reason to fail the run, which has already been
 * submitted.
 */
export async function saveRunPurpose(
  ctx: GalaxyContext,
  historyId: string,
  reply: unknown,
  note: string,
): Promise<number> {
  const r = (reply !== null && typeof reply === "object" ? reply : {}) as Record<string, unknown>;
  let saved = 0;
  const datasets = itemIds(r["outputs"]);
  if (datasets.length) {
    try {
      const kept = await legacyPut<unknown>(ctx, contentsPath(historyId), {
        params: { query: { keys: "id,annotation" } },
        body: {
          items: datasets.map((id) => ({
            history_content_type: "dataset",
            id,
          })),
          annotation: note,
        },
      });
      for (const item of Array.isArray(kept) ? kept : []) {
        if (item !== null && typeof item === "object" && (item as { annotation?: unknown }).annotation === note)
          saved += 1;
      }
    } catch {
      // The run stands; the sentence says how many outputs kept the purpose.
    }
  }
  const collections = itemIds([
    ...(Array.isArray(r["output_collections"]) ? r["output_collections"] : []),
    ...(Array.isArray(r["implicit_collections"]) ? r["implicit_collections"] : []),
  ]);
  for (const collectionId of collections) {
    try {
      const updated = await legacyPut<Record<string, unknown>>(
        ctx,
        contentsPath(historyId, "dataset_collections", collectionId),
        { body: { annotation: note } },
      );
      if (updated?.["annotation"] === note) saved += 1;
    } catch {
      // As above.
    }
  }
  return saved;
}

/** The clause run_tool's sentence ends with when a purpose was given. */
export const purposeClause = (saved: number): string =>
  saved ? `. Purpose saved on ${saved} output(s).` : ". The purpose could not be saved on the outputs.";

const input = {
  historyId: z
    .string()
    .describe(
      "Encoded id of the history. Without datasetIds or collectionIds, the history's own purpose is rewritten.",
    ),
  purpose: z
    .string()
    .describe(
      "The new purpose, replacing the one saved before, as briefly as makes it clear: what the history, " +
        "dataset or collection is for; one paragraph, at most 1000 characters for the history and 300 for " +
        "a dataset or collection. It is kept in Galaxy: no personal details.",
    ),
  datasetIds: z
    .array(z.string())
    .nullish()
    .describe("Encoded ids of datasets in that history whose purpose is rewritten instead."),
  collectionIds: z
    .array(z.string())
    .nullish()
    .describe(
      "Encoded ids of collections in that history whose purpose is rewritten instead; Galaxy keeps a " +
        "collection's from 27.0. At most 100 ids with datasetIds.",
    ),
};

type In = {
  historyId: string;
  purpose: string;
  datasetIds?: string[] | null;
  collectionIds?: string[] | null;
};

export interface PurposeTarget {
  src: "history" | "hda" | "hdca";
  id: string;
}

export interface UpdatedPurposes {
  /** A dataset and a collection can share an encoded id, so each entry says which it is. */
  updated: PurposeTarget[];
  unchanged: (PurposeTarget & { reason: string })[];
}

const replaceable = (annotation: unknown): boolean =>
  annotation == null ||
  annotation === "" ||
  (typeof annotation === "string" && annotation.startsWith(PURPOSE_NOTE_PREFIX));

const NOT_OURS = "Its annotation was not written by these tools.";
// A reply without the annotation key says nothing of what is there, so nothing is written.
const NOT_READ = "Galaxy did not return its current annotation.";
const COLLECTION_NOT_READ = "Galaxy did not return its current annotation; a collection has one from Galaxy 27.0.";

async function run(i: In, ctx: GalaxyContext): Promise<UpdatedPurposes> {
  // As the other server refuses them: there, an empty id changes the path bioblend builds.
  if (pyStrip(i.historyId) === "") {
    throw new GalaxyValidationError("history_id must not be empty. Nothing was sent to Galaxy.");
  }
  let targets: { kind: "dataset" | "collection"; id: string }[] | null = null;
  if (i.datasetIds != null || i.collectionIds != null) {
    targets = [
      ...[...new Set(i.datasetIds ?? [])].map((id) => ({
        kind: "dataset" as const,
        id,
      })),
      ...[...new Set(i.collectionIds ?? [])].map((id) => ({
        kind: "collection" as const,
        id,
      })),
    ];
    if (targets.length === 0 || targets.length > MAX_PURPOSE_ITEMS) {
      throw new GalaxyValidationError(
        `dataset_ids and collection_ids must name 1 to ${MAX_PURPOSE_ITEMS} items together, or be left ` +
          "out to rewrite the history's purpose. Nothing was sent to Galaxy.",
      );
    }
    if (targets.some(({ id }) => pyStrip(id) === "")) {
      throw new GalaxyValidationError(
        "dataset_ids and collection_ids must not hold an empty id. Nothing was sent to Galaxy.",
      );
    }
  }
  const note = purposeNote(i.purpose, targets === null ? HISTORY_PURPOSE_MAX_CHARS : ITEM_PURPOSE_MAX_CHARS)!;
  const updated: UpdatedPurposes["updated"] = [];
  const unchanged: UpdatedPurposes["unchanged"] = [];
  if (targets === null) {
    // The history's own purpose fails the way update_history does when Galaxy refuses.
    const current = await legacyGet(ctx, `/api/histories/${encodeURIComponent(i.historyId)}`);
    if (!hasAnnotation(current)) {
      unchanged.push({ src: "history", id: i.historyId, reason: NOT_READ });
    } else if (!replaceable(annotationOf(current))) {
      unchanged.push({ src: "history", id: i.historyId, reason: NOT_OURS });
    } else {
      await updateHistory({ historyId: i.historyId, annotation: note }, ctx);
      updated.push({ src: "history", id: i.historyId });
    }
  }
  // Each item's Galaxy failure, to keep its kind when every one of them failed that way.
  const refusals: GalaxyError[] = [];
  const refused = (err: unknown, what: string): string => {
    if (!(err instanceof GalaxyError)) throw err;
    refusals.push(err);
    const status = err.http?.status;
    return typeof status === "number" ? `${what} (HTTP ${status}).` : `${what}.`;
  };
  for (const { kind, id } of targets ?? []) {
    const src = kind === "dataset" ? "hda" : "hdca";
    const path =
      kind === "dataset" ? contentsPath(i.historyId, id) : contentsPath(i.historyId, "dataset_collections", id);
    let current: unknown;
    try {
      // view=collection: the history_id and, from 27.0, the annotation, without the elements.
      current = await legacyGet(ctx, path, kind === "collection" ? { params: { query: { view: "collection" } } } : {});
    } catch (err) {
      unchanged.push({
        src,
        id,
        reason: refused(err, `Galaxy did not return the ${kind} in this history`),
      });
      continue;
    }
    const holder = (current as { history_id?: unknown } | null)?.history_id;
    if (holder != null && holder !== i.historyId) {
      // Galaxy finds an item by its id alone, in whichever history holds it.
      unchanged.push({ src, id, reason: "It is not in this history." });
      continue;
    }
    if (!hasAnnotation(current)) {
      unchanged.push({ src, id, reason: kind === "dataset" ? NOT_READ : COLLECTION_NOT_READ });
      continue;
    }
    if (!replaceable(annotationOf(current))) {
      unchanged.push({ src, id, reason: NOT_OURS });
      continue;
    }
    let saved: unknown;
    try {
      saved = await legacyPut(ctx, path, { body: { annotation: note } });
    } catch (err) {
      unchanged.push({
        src,
        id,
        reason: refused(err, "Galaxy did not save the purpose"),
      });
      continue;
    }
    if (kind === "collection" && annotationOf(saved) !== note) {
      // Galaxy before 27.0 accepts a collection's annotation and drops it.
      unchanged.push({
        src,
        id,
        reason: "Galaxy did not keep it; a collection keeps one from Galaxy 27.0.",
      });
      continue;
    }
    // Galaxy answers {} and changes nothing for a dataset that is not in this history.
    if (saved === null || typeof saved !== "object" || Object.keys(saved).length === 0) {
      unchanged.push({ src, id, reason: "It is not in this history." });
      continue;
    }
    updated.push({ src, id });
  }
  if (updated.length === 0) {
    const reasons = unchanged.map((u) => `${u.src} ${u.id}: ${u.reason}`).join(" ");
    const message = `No purpose was updated. ${reasons}`;
    // Every item failed in Galaxy: the kind is Galaxy's, so a refused key still reads as auth.
    if (refusals.length > 0 && refusals.length === unchanged.length) throw sameKind(refusals[0]!, message);
    throw new GalaxyValidationError(message);
  }
  return { updated, unchanged };
}

const hasAnnotation = (item: unknown): boolean =>
  item !== null && typeof item === "object" && Object.hasOwn(item, "annotation");

const annotationOf = (item: unknown): unknown =>
  item !== null && typeof item === "object" ? (item as { annotation?: unknown }).annotation : undefined;

/** A sentence of ours that keeps the kind of the Galaxy failure behind it. */
function sameKind(err: GalaxyError, message: string): GalaxyError {
  if (err instanceof GalaxyAuthError) return new GalaxyAuthError(message);
  if (err instanceof GalaxyNotFoundError) return new GalaxyNotFoundError(message);
  if (err instanceof GalaxyConnectionError) return new GalaxyConnectionError(message, err.status);
  return new GalaxyValidationError(message);
}

export const updatePurposeOp: Operation<typeof input, UpdatedPurposes> = {
  name: "update_purpose", // parity: Python server update_purpose
  domain: "histories",
  summary:
    "Rewrite the purpose run_tool or create_history saved, when the plan changes. Only an empty " +
    'annotation or one starting with "AI assistant: " is replaced, so one a person wrote is left alone ' +
    "unless it keeps that prefix.",
  input,
  readOnly: false,
  run,
  project: (d) => ({
    message:
      `Updated ${d.updated.length} purpose(s).` +
      (d.unchanged.length ? ` Left ${d.unchanged.length} unchanged; see data.unchanged.` : ""),
  }),
  // server.py, update_purpose: a Galaxy failure on the history is format_error("Update
  // purpose", e), a bioblend GET or PUT; one on a dataset is caught and named in its reason.
  failure: {
    action: "Update purpose",
    shape: (facts) => (facts.method === "GET" ? "bioblend-get" : "bioblend-write"),
  },
};

register(updatePurposeOp as AnyOperation);

export const updatePurpose = (i: In, ctx: GalaxyContext) =>
  runOperation(updatePurposeOp, i as InputOf<typeof input>, ctx);
