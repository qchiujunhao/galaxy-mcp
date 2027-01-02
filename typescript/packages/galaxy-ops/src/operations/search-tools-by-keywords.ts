import { z } from "zod";
import type { GalaxyContext } from "../context";
import { pyContains, pyLower, pyStrip } from "../python-str";
import { toolFamily, withToolList, type ToolListItem } from "../tool-list";
import { paginate, shrinkPaged, validatePagination, wirePagination, type Paged } from "./pagination";
import { register, runOperation } from "./registry";
import { galaxyToolSearch, rankTools } from "./search-tools-by-name";
import type { AnyOperation, InputOf, Operation } from "./types";

export interface ToolKeywordMatch {
  id: string;
  name?: string;
  description?: string;
  versions?: string[];
}

const DEFAULT_LIMIT = 50;
// Python's ceiling for this tool; a window one surface refuses the other refuses.
const MAX_LIMIT = 200;

const input = {
  keywords: z.array(z.string()).describe("keywords or short phrases, each searched for in Galaxy's search index"),
  limit: z.number()
    .int()
    .default(DEFAULT_LIMIT)
    .describe(`Matches to return per page (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT})`),
  offset: z.number()
    .int()
    .default(0)
    .describe("Skip the first N matches. Pass pagination.nextOffset for the next page."),
};
type In = { keywords: string[]; limit?: number; offset?: number };

/**
 * server.py's `search_tools_by_keywords`, as Galaxy's own MCP server does it: each keyword is
 * searched for on its own, as search_tools_by_name searches a query; the tools found by any come
 * back once each, those whose name or description holds more of the keywords first, otherwise in
 * the order they were found.
 */
async function run(i: In, ctx: GalaxyContext): Promise<Paged<ToolKeywordMatch>> {
  const limit = i.limit ?? DEFAULT_LIMIT;
  const offset = i.offset ?? 0;
  validatePagination(limit, offset, { maxLimit: MAX_LIMIT });
  const keywords = i.keywords.filter((keyword) => pyStrip(keyword));

  const answers: { keyword: string; ids: string[] | null }[] = [];
  for (const keyword of keywords) {
    answers.push({ keyword, ids: await galaxyToolSearch(ctx, keyword) });
  }
  const hits = answers.every(({ ids }) => ids) ? answers.flatMap(({ ids }) => ids ?? []) : null;
  const found = await withToolList(ctx, hits, keywords, (tools) => {
    const byFamily = new Map<string, ToolListItem>();
    for (const { keyword, ids } of answers) {
      for (const tool of rankTools(keyword, tools, ids)) {
        const family = toolFamily(tool.id);
        if (!byFamily.has(family)) byFamily.set(family, tool);
      }
    }
    return byFamily;
  });
  // The other server's `lower()` and `in`, which compare code points.
  const needles = keywords.map((keyword) => pyLower(keyword));
  const held = (tool: ToolListItem): number => {
    const name = pyLower(typeof tool.name === "string" ? tool.name : "");
    const description = pyLower(typeof tool.description === "string" ? tool.description : "");
    return needles.filter((kw) => pyContains(name, kw) || pyContains(description, kw)).length;
  };
  // A stable sort, as Python's is: equal counts keep the order they were found in.
  const matches = [...found.values()]
    .map((tool) => ({ tool, held: held(tool) }))
    .sort((a, b) => b.held - a.held)
    .map(({ tool }) => ({
      id: tool.id,
      name: typeof tool.name === "string" ? tool.name : "",
      description: typeof tool.description === "string" ? tool.description : "",
      versions: Array.isArray(tool.versions) ? (tool.versions as string[]) : [],
    }));
  return paginate(matches, { limit, offset, noun: "tools" });
}

export const searchToolsByKeywordsOp: Operation<typeof input, Paged<ToolKeywordMatch>> = {
  name: "search_tools_by_keywords",
  domain: "tools",
  summary:
    "Search Galaxy tools by several keywords, each through Galaxy's own search index, tools holding more of them first.",
  input,
  run,
  budget: {
    rows: (out) => out.items.length,
    shrink: (out, keep) => shrinkPaged(out, keep, "tools"),
  },
  project: (out, i) => ({
    data: out.items,
    // The other server's sentence, word for word; the budget is measured on it too.
    message:
      `Found ${out.pagination.total} tools matching keywords: ` +
      `${i.keywords.join(", ")}, returning ${out.items.length}`,
    count: out.items.length,
    pagination: wirePagination(out.pagination),
  }),
  // server.py, search_tools_by_keywords: its own sentence, not format_error's, so no hint
  // and no context.
  failure: {
    shape: "bioblend-get",
    sentence: (text) => `Failed to search tools by keywords: ${text}`,
  },
};

register(searchToolsByKeywordsOp as AnyOperation);

// A library caller may leave the paged arguments out; run() applies the same
// defaults the schema declares for the parsed surface path.
export const searchToolsByKeywords = (i: In, ctx: GalaxyContext) =>
  runOperation(searchToolsByKeywordsOp, i as InputOf<typeof input>, ctx);
