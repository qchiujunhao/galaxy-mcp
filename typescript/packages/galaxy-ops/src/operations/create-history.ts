import { z } from "zod";
import type { PostJson } from "../bindings";
import type { GalaxyContext } from "../context";
import { httpError } from "../errors";
import { legacyPut } from "../legacy";
import { envelopeFact, readFact, recordFact } from "./envelope-facts";
import { HISTORY_PURPOSE_MAX_CHARS, purposeNote } from "./purpose";
import { register, runOperation } from "./registry";
import type { AnyOperation, Operation } from "./types";

export type CreatedHistory = PostJson<"/api/histories">;

const input = {
  historyName: z.string().min(1).describe("Name for the new history"),
  purpose: z
    .string()
    .nullish()
    .describe(
      "What the history is for, as briefly as makes it clear to someone opening it in Galaxy: " +
        "usually the question, the input data and the planned steps; one paragraph, at most 1000 " +
        "characters. Saved as the history's annotation. Anyone the history is shared with can read " +
        "it: the analysis purpose only, no personal details. Optional; update_purpose rewrites it " +
        "as the analysis moves on.",
    ),
};
type In = { historyName: string; purpose?: string | null };

/** Whether the purpose was saved as the annotation, when one was given. */
const purposeSaved = envelopeFact<boolean>("create_history.purpose_saved");

async function run(i: In, ctx: GalaxyContext): Promise<CreatedHistory> {
  const note = purposeNote(i.purpose, HISTORY_PURPOSE_MAX_CHARS);
  // The endpoint is form-urlencoded; serialize the body accordingly. The body type marks
  // all_datasets/archive_type required, but the server defaults them -- only `name` is sent,
  // so the `as never` cast is intentional (keep it; do not "fix" the required fields).
  const { data, error, response } = await ctx.client.POST("/api/histories", {
    body: { name: i.historyName } as never,
    bodySerializer: (b: unknown) => new URLSearchParams(b as Record<string, string>).toString(),
    headers: { "content-type": "application/x-www-form-urlencoded" },
  });
  if (error || !data) throw httpError(response, error);
  let history = data as CreatedHistory;
  if (note !== null) {
    // Galaxy takes no annotation with the creation itself before 26.1, so it is written
    // straight after; a failure never undoes or fails the creation.
    let saved = true;
    try {
      const updated = await legacyPut<unknown>(ctx, `/api/histories/${encodeURIComponent(String(data.id))}`, {
        body: { annotation: note },
      });
      if (updated !== null && typeof updated === "object") history = { ...history, ...updated };
    } catch {
      saved = false;
    }
    recordFact(ctx, purposeSaved, saved);
  }
  return history;
}

export const createHistoryOp: Operation<typeof input, CreatedHistory> = {
  name: "create_history",
  domain: "histories",
  summary: "Create a new history with the given name.",
  input,
  readOnly: false,
  run,
  // The name that was ASKED for, which is the one server.py's sentence carries
  // (create_history): Galaxy is free to hand back a different one, and the caller
  // reading this line is being told what it requested went through.
  project: (_h, i, facts) => {
    const saved = readFact(facts, purposeSaved);
    const purpose =
      i.purpose == null
        ? ""
        : saved
          ? ". Purpose saved as its annotation."
          : ". The purpose could not be saved as its annotation.";
    return { message: `Created history '${i.historyName}'${purpose}` };
  },
  // server.py, create_history: alone among the tools, it has no try block at all, so
  // bioblend's own text is the whole sentence -- no action, no hint, no context.
  failure: { shape: "bioblend-write" },
};

register(createHistoryOp as AnyOperation);

export const createHistory = (i: In, ctx: GalaxyContext) => runOperation(createHistoryOp, i, ctx);
