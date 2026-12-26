import { z } from "zod";
import type { GetJson } from "../bindings";
import type { GalaxyContext } from "../context";
import { httpError } from "../errors";
import { paginate, shrinkPaged, wirePagination, type Paged } from "./pagination";
import { register, runOperation } from "./registry";
import type { AnyOperation, InputOf, Operation } from "./types";

type HistoryIndex = GetJson<"/api/histories">;
type History = HistoryIndex extends readonly (infer T)[] ? T : never;
export type Histories = Paged<History>;

const input = {
  // Null, not just absent: Python declares this one `int | None`, so a client that
  // sends null is asking for the default rather than making a mistake.
  limit: z.number()
    .int()
    .nullish()
    .describe("Max histories to return. Unset asks for all of them. Either way the list is cut short when it would not fit the output budget."),
  offset: z.number()
    .int()
    .default(0)
    .describe("Skip the first N histories. Pass pagination.nextOffset to walk to the following page."),
  name: z
    .string()
    .nullish()
    .describe(
      'Return only histories with exactly this name. The match is exact and case-sensitive, ' +
        'not a substring: name="RNA" does not match "RNA-seq analysis".',
    ),
};
type In = { limit?: number | null; offset?: number; name?: string | null };

async function run(i: In, ctx: GalaxyContext): Promise<Histories> {
  const offset = i.offset ?? 0;
  // Unwindowed, because the other surface ends up fetching everything anyway: it
  // asks Galaxy for the page and then asks again unpaged to count what matched.
  // One fetch, the same answer, and a total that is a count rather than a guess.
  const { data, error, response } = await ctx.client.GET("/api/histories", {
    params: { query: { limit: null, offset: null } },
  });
  if (error || !data) throw httpError(response, error);
  const all = data as History[];
  // Exact equality, because that is what bioblend does on the other surface:
  // `[h for h in histories if h["name"] == name]`, and it filters whenever the
  // caller supplied a name at all, an empty one included.
  const matching =
    i.name != null ? all.filter((h) => (h as { name?: string }).name === i.name) : all;
  // No limit means no window, and `||` rather than `??` on purpose: bioblend drops
  // a falsy limit with `if limit:`, so zero means unset there and means unset here.
  // One page then holds everything there is, which is what the other surface
  // answers when it has no window to report.
  return paginate(matching, {
    limit: i.limit || Math.max(matching.length, 1),
    offset,
    noun: "histories",
  }) as Histories;
}

export const getHistoriesOp: Operation<typeof input, Histories> = {
  name: "get_histories",
  domain: "histories",
  summary: "List the current user's histories (id, name, counts). Optional exact-name filter.",
  input,
  run,
  // Python's _budgeted_page: the list is cut until the text a model reads fits, and the
  // next page starts at the first history this one did not return.
  budget: {
    rows: (out) => out.items.length,
    shrink: (out, keep) => shrinkPaged(out, keep, "histories"),
  },
  project: (out, i) => {
    const returned = out.items.length;
    // No limit and nothing cut: there is no window to describe.
    const whole = i.limit == null && !out.pagination.trimmedForSize;
    return {
      data: out.items,
      // Two sentences, because server.py's get_histories has two: a window is described
      // out of what matched, and a whole list has none. Neither is singular for one row.
      message:
        whole
          ? `Retrieved ${returned} histories`
          : `Retrieved ${returned} of ${out.pagination.total} histories`,
      count: returned,
      // The Python tool returns no pagination block at all for a whole list, and neither
      // does this one. run() still windows, because a library caller wants a Paged either way.
      pagination: whole ? null : wirePagination(out.pagination),
    };
  },
  // server.py, get_histories: its own sentence, and its own advice after it.
  failure: {
    shape: "bioblend-get",
    sentence: (text) =>
      `Failed to get histories: ${text}. Check your connection to Galaxy and that you have ` +
      "permission to view histories.",
  },
};

register(getHistoriesOp as AnyOperation);

// A library caller may leave the paged arguments out; run() applies the same
// defaults the schema declares for the parsed surface path.
export const getHistories = (i: In, ctx: GalaxyContext) =>
  runOperation(getHistoriesOp, i as InputOf<typeof input>, ctx);
