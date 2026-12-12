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
 * update_purpose can rewrite them and leave every note a person wrote alone. The checks and
 * sentences are the Python server's word for word (server.py, _purpose_note); change both.
 */
export const PURPOSE_NOTE_PREFIX = "AI assistant: ";
export const RUN_PURPOSE_MAX_CHARS = 300;
export const HISTORY_PURPOSE_MAX_CHARS = 1000;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTER = /[\x00-\x1f\x7f-\x9f]/;

/** The annotation a purpose is saved as, or null without one. Refused before sending. */
export function purposeNote(
  purpose: string | null | undefined,
  maxChars: number,
): string | null {
  if (purpose == null) return null;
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

/** The ids of the records in one of a tool run reply's lists, in order, each once. */
function itemIds(items: unknown): string[] {
  const ids: string[] = [];
  for (const item of Array.isArray(items) ? items : []) {
    const id =
      item !== null && typeof item === "object"
        ? (item as { id?: unknown }).id
        : undefined;
    if (typeof id === "string" && id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

const contentsPath = (historyId: string, ...rest: string[]) =>
  ["/api/histories", historyId, "contents", ...rest]
    .map((part, n) => (n ? encodeURIComponent(part) : part))
    .join("/");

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
  const r = (
    reply !== null && typeof reply === "object" ? reply : {}
  ) as Record<string, unknown>;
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
        if (
          item !== null &&
          typeof item === "object" &&
          (item as { annotation?: unknown }).annotation === note
        )
          saved += 1;
      }
    } catch {
      // The run stands; the sentence says how many outputs kept the purpose.
    }
  }
  const collections = itemIds([
    ...(Array.isArray(r["output_collections"]) ? r["output_collections"] : []),
    ...(Array.isArray(r["implicit_collections"])
      ? r["implicit_collections"]
      : []),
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
  saved
    ? `. Purpose saved on ${saved} output(s).`
    : ". The purpose could not be saved on the outputs.";

const input = {
  historyId: z
    .string()
    .describe(
      "Encoded id of the history. Without dataset_ids, the history's own note is rewritten.",
    ),
  purpose: z
    .string()
    .describe(
      "The new note, replacing the one written before, as briefly as makes it clear: what the " +
        "history or dataset is for and, once known, what was found; one paragraph, at most 1000 " +
        "characters. Anyone the history is shared with can read it: no personal details.",
    ),
  datasetIds: z
    .array(z.string())
    .nullish()
    .describe(
      "Encoded ids of datasets in that history whose notes are rewritten instead, at most 100.",
    ),
};

type In = { historyId: string; purpose: string; datasetIds?: string[] | null };

export interface UpdatedPurposes {
  updated: string[];
  unchanged: { id: string; reason: string }[];
}

const replaceable = (annotation: unknown): boolean =>
  annotation == null ||
  annotation === "" ||
  (typeof annotation === "string" &&
    annotation.startsWith(PURPOSE_NOTE_PREFIX));

async function run(i: In, ctx: GalaxyContext): Promise<UpdatedPurposes> {
  const note = purposeNote(i.purpose, HISTORY_PURPOSE_MAX_CHARS)!;
  let targets: string[] | null = null;
  if (i.datasetIds != null) {
    targets = [...new Set(i.datasetIds)];
    if (targets.length === 0 || targets.length > 100) {
      throw new GalaxyValidationError(
        "dataset_ids must name 1 to 100 datasets, or be left out to rewrite the history's note. " +
          "Nothing was sent to Galaxy.",
      );
    }
  }
  const updated: string[] = [];
  const unchanged: { id: string; reason: string }[] = [];
  if (targets === null) {
    // The history's own note fails the way update_history does when Galaxy refuses.
    const current = await legacyGet(
      ctx,
      `/api/histories/${encodeURIComponent(i.historyId)}`,
    );
    if (!replaceable(annotationOf(current))) {
      unchanged.push({
        id: i.historyId,
        reason: "Its note was not written by these tools.",
      });
    } else {
      await updateHistory({ historyId: i.historyId, annotation: note }, ctx);
      updated.push(i.historyId);
    }
  }
  // Each dataset's Galaxy failure, to keep its kind when every one of them failed that way.
  const refusals: GalaxyError[] = [];
  const refused = (err: unknown, what: string): string => {
    if (!(err instanceof GalaxyError)) throw err;
    refusals.push(err);
    const status = err.http?.status;
    return typeof status === "number"
      ? `${what} (HTTP ${status}).`
      : `${what}.`;
  };
  for (const id of targets ?? []) {
    const path = contentsPath(i.historyId, id);
    let current: unknown;
    try {
      current = await legacyGet(ctx, path);
    } catch (err) {
      unchanged.push({
        id,
        reason: refused(
          err,
          "Galaxy did not return the dataset in this history",
        ),
      });
      continue;
    }
    if (!replaceable(annotationOf(current))) {
      unchanged.push({
        id,
        reason: "Its note was not written by these tools.",
      });
      continue;
    }
    let saved: unknown;
    try {
      saved = await legacyPut(ctx, path, { body: { annotation: note } });
    } catch (err) {
      unchanged.push({
        id,
        reason: refused(err, "Galaxy did not save the note"),
      });
      continue;
    }
    // Galaxy answers {} and changes nothing for a dataset that is not in this history.
    if (
      saved === null ||
      typeof saved !== "object" ||
      Object.keys(saved).length === 0
    ) {
      unchanged.push({ id, reason: "It is not in this history." });
      continue;
    }
    updated.push(id);
  }
  if (updated.length === 0) {
    const reasons = unchanged.map((u) => `${u.id}: ${u.reason}`).join(" ");
    const message = `No note was updated. ${reasons}`;
    // Every dataset failed in Galaxy: the kind is Galaxy's, so a refused key still reads as auth.
    if (refusals.length > 0 && refusals.length === unchanged.length)
      throw sameKind(refusals[0]!, message);
    throw new GalaxyValidationError(message);
  }
  return { updated, unchanged };
}

const annotationOf = (item: unknown): unknown =>
  item !== null && typeof item === "object"
    ? (item as { annotation?: unknown }).annotation
    : undefined;

/** A sentence of ours that keeps the kind of the Galaxy failure behind it. */
function sameKind(err: GalaxyError, message: string): GalaxyError {
  if (err instanceof GalaxyAuthError) return new GalaxyAuthError(message);
  if (err instanceof GalaxyNotFoundError)
    return new GalaxyNotFoundError(message);
  if (err instanceof GalaxyConnectionError)
    return new GalaxyConnectionError(message, err.status);
  return new GalaxyValidationError(message);
}

export const updatePurposeOp: Operation<typeof input, UpdatedPurposes> = {
  name: "update_purpose", // parity: Python server update_purpose
  domain: "histories",
  summary:
    "Rewrite the note saved by run_tool's or create_history's purpose, when the plan changes or the " +
    "analysis ends, e.g. to add what was found. A note a person wrote is never replaced: only an empty " +
    "note or one these tools wrote is.",
  input,
  readOnly: false,
  run,
  project: (d) => ({
    message:
      `Updated ${d.updated.length} note(s).` +
      (d.unchanged.length
        ? ` Left ${d.unchanged.length} unchanged; see data.unchanged.`
        : ""),
  }),
  // server.py, update_purpose: a Galaxy failure on the history is format_error("Update
  // purpose", e), a bioblend GET or PUT; one on a dataset is caught and named in its reason.
  failure: {
    action: "Update purpose",
    shape: (facts) =>
      facts.method === "GET" ? "bioblend-get" : "bioblend-write",
  },
};

register(updatePurposeOp as AnyOperation);

export const updatePurpose = (i: In, ctx: GalaxyContext) =>
  runOperation(updatePurposeOp, i as InputOf<typeof input>, ctx);
