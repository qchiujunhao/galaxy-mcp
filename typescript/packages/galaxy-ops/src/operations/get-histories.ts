import { z } from "zod";
import type { GetJson } from "../bindings";
import type { GalaxyContext } from "../context";
import { GalaxyConnectionError, httpError } from "../errors";
import { paginationInfo, shrinkPaged, validatePagination, wirePagination, type Paged } from "./pagination";
import { register, runOperation } from "./registry";
import type { AnyOperation, InputOf, Operation } from "./types";

type HistoryIndex = GetJson<"/api/histories">;
type History = HistoryIndex extends readonly (infer T)[] ? T : never;
export type Histories = Paged<History>;

// Python's default. Neither surface has a ceiling here; what bounds a page is the
// output budget both measure on the way out.
const DEFAULT_LIMIT = 100;

const input = {
  limit: z.number()
    .int()
    .default(DEFAULT_LIMIT)
    .describe(`Histories to return per page, most recently created first (default ${DEFAULT_LIMIT})`),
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
type In = { limit?: number; offset?: number; name?: string | null };

// server.py, get_histories: its own sentence, and its own advice after it.
const failed = (text: string) =>
  `Failed to get histories: ${text}. Check your connection to Galaxy and that you have ` +
  "permission to view histories.";
const notAList = (status: number) =>
  new GalaxyConnectionError(failed("the history index did not return a list"), status);

async function run(i: In, ctx: GalaxyContext): Promise<Histories> {
  const limit = i.limit ?? DEFAULT_LIMIT;
  const offset = i.offset ?? 0;
  validatePagination(limit, offset);
  // Galaxy filters before it cuts the window, on the whole name, case and all; an empty
  // name is a filter too.
  const matching = i.name != null ? { q: ["name"], qv: [i.name] } : {};
  const { data, error, response } = await ctx.client.GET("/api/histories", {
    params: { query: { ...matching, limit, offset } },
  });
  if (error || !data) throw httpError(response, error);
  if (!Array.isArray(data)) throw notAList(response.status);
  const items = data as History[];
  // The index sends no total. A short page is the end of the list and says it by itself.
  const total =
    items.length < limit && (items.length > 0 || offset === 0)
      ? offset + items.length
      : await countHistories(i.name, ctx);
  return {
    items,
    pagination: paginationInfo({ total, returned: items.length, limit, offset, noun: "histories" }),
  };
}

/**
 * How many histories the user has, or has of one name.
 *
 * Galaxy counts the first and takes no filter there, so for a name the ids of the matches
 * are counted here.
 */
async function countHistories(name: string | null | undefined, ctx: GalaxyContext): Promise<number> {
  if (name != null) {
    const { data, error, response } = await ctx.client.GET("/api/histories", {
      params: { query: { q: ["name"], qv: [name], keys: "id" } },
    });
    if (error || !data) throw httpError(response, error);
    if (!Array.isArray(data)) throw notAList(response.status);
    return data.length;
  }
  const { data, error, response } = await ctx.client.GET("/api/histories/count");
  // Not `!data`: zero is a count.
  if (error || data === undefined) throw httpError(response, error);
  if (!Number.isInteger(data)) {
    throw new GalaxyConnectionError(failed("the history count is not a number"), response.status);
  }
  return data;
}

export const getHistoriesOp: Operation<typeof input, Histories> = {
  name: "get_histories",
  domain: "histories",
  summary:
    "List the current user's histories (id, name, counts), most recently created first, one page " +
    "at a time. Optional exact-name filter.",
  input,
  run,
  budget: {
    rows: (out) => out.items.length,
    shrink: (out, keep) => shrinkPaged(out, keep, "histories"),
  },
  project: (out) => ({
    data: out.items,
    message: `Retrieved ${out.items.length} of ${out.pagination.total} histories`,
    count: out.items.length,
    pagination: wirePagination(out.pagination),
  }),
  failure: { shape: "bioblend-get", sentence: failed },
};

register(getHistoriesOp as AnyOperation);

// A library caller may leave the paged arguments out; run() applies the same
// defaults the schema declares for the parsed surface path.
export const getHistories = (i: In, ctx: GalaxyContext) =>
  runOperation(getHistoriesOp, i as InputOf<typeof input>, ctx);
