import type { GalaxyContext } from "./context";
import { legacyGet } from "./legacy";
import { Turns } from "./turns";

/** Hand-typed: Galaxy's tool list endpoint is not in the OpenAPI bindings. */
export interface ToolListItem {
  id: string;
  name?: string;
  description?: string;
  [k: string]: unknown;
}

/** A tool ID without its version: a Tool Shed GUID loses its last segment. */
export function toolFamily(toolId: string): string {
  return toolId.includes("/repos/") ? toolId.slice(0, toolId.lastIndexOf("/")) : toolId;
}

/** The tool's own ID: the segment of a Tool Shed GUID before the version. */
export function shortToolId(toolId: string): string {
  const parts = toolId.split("/");
  return toolId.includes("/repos/") && parts.length > 2 ? (parts[parts.length - 2] ?? toolId) : toolId;
}

/** What a server lists to anyone, signed in or not. */
interface PublicList {
  tools: ToolListItem[];
  ids: Set<string>;
  /** Every ID, lowercase, in the forms a search matches it: whole, without its version, short. */
  names: Set<string>;
  /** Tools the search index names and no list holds, because the server hides them. */
  hidden: Set<string>;
  fetchedAt: number;
}

const MAX_AGE_MS = 60 * 60 * 1000;
/** Others wait for a list being fetched, so a server that never finishes one must not hold them. */
const FETCH_LIMIT_MS = 2 * 60 * 1000;
const publicLists = new Map<string, Promise<PublicList>>();

/** Forget the lists -- for tests only. */
export function __resetToolListsForTest(): void {
  publicLists.clear();
}

/**
 * A caller's own list is as large as the public one (20 MB of JSON on usegalaxy.eu, several times
 * that once parsed), so few are in memory at once. Counted per server: one that answers slowly
 * holds up only its own callers.
 */
const ownLists = new Turns(2);

async function fetchList(
  ctx: GalaxyContext,
  signal: AbortSignal | undefined,
  init: object = {},
): Promise<ToolListItem[]> {
  const limit = AbortSignal.timeout(FETCH_LIMIT_MS);
  const listed = await legacyGet<ToolListItem[]>(ctx, "/api/tools", {
    params: { query: { in_panel: false } },
    signal: signal ? AbortSignal.any([signal, limit]) : limit,
    ...init,
  });
  // A 200 carrying something other than a list is Galaxy breaking its contract.
  return Array.isArray(listed) ? listed : [];
}

/** The server's public list, asked for without the caller's key and shared by all callers. */
async function publicList(ctx: GalaxyContext, server: string): Promise<PublicList> {
  const known = publicLists.get(server);
  if (known && Date.now() - (await known).fetchedAt < MAX_AGE_MS) return known;
  // Another caller may have renewed it while this one waited.
  const current = publicLists.get(server);
  if (current && current !== known) return current;
  const fetching = fetchList(ctx, undefined, { headers: { "x-api-key": null } }).then((tools) => ({
    tools,
    ids: new Set(tools.map((tool) => tool.id)),
    names: new Set(
      tools.flatMap(({ id }) => [id, toolFamily(id), shortToolId(id)].map((name) => name.toLowerCase())),
    ),
    hidden: new Set<string>(),
    fetchedAt: Date.now(),
  }));
  publicLists.set(server, fetching);
  fetching.catch(() => {
    if (publicLists.get(server) === fetching) publicLists.delete(server);
  });
  return fetching;
}

/** Whether the public list holds every tool found, apart from those the server hides. */
async function holdsAll(list: PublicList, found: string[], ctx: GalaxyContext): Promise<boolean> {
  for (const id of found) {
    if (list.ids.has(id) || list.hidden.has(id)) continue;
    const tool = await legacyGet<ToolListItem>(ctx, `/api/tools/${encodeURI(id)}`);
    if (!tool.hidden) return false;
    list.hidden.add(id);
  }
  return true;
}

/**
 * A tool ID, plain or from a Tool Shed with or without its version. Nothing else may go into the
 * path: GET /api/tools/{id}/reload, for one, reloads the tool.
 */
const TOOL_ID = /^\w[\w+.-]*(\/repos(\/\w[\w+.-]*){3}(\/\d[\w+.-]*)?)?$/;

/**
 * Whether a query is the ID of a tool that only the caller's own list holds. Galaxy's search does
 * not find every tool by its ID: it leaves out data managers, which only administrators see.
 */
async function namesAnother(list: PublicList, query: string, ctx: GalaxyContext): Promise<boolean> {
  const id = query.trim();
  if (!TOOL_ID.test(id) || list.names.has(id.toLowerCase())) return false;
  try {
    return !(await holdsAll(list, [id], ctx));
  } catch {
    return false; // No such tool, or not for this caller.
  }
}

/**
 * Give `use` the tools to look through for `queries`, given what Galaxy's search found (null:
 * nothing usable).
 *
 * That is the public list when it holds all of them. Otherwise it is the caller's own list: the
 * server restricts a tool to some users, or has installed one since. `use` is synchronous so that
 * a list is never held while another request is awaited.
 */
export async function withToolList<R>(
  ctx: GalaxyContext,
  found: string[] | null,
  queries: string[],
  use: (tools: ToolListItem[]) => R,
): Promise<R> {
  if (found && ctx.baseUrl) {
    try {
      const list = await publicList(ctx, ctx.baseUrl);
      let enough = await holdsAll(list, found, ctx);
      for (const query of queries) enough &&= !(await namesAnother(list, query, ctx));
      if (enough) return use(list.tools);
    } catch {
      // A server that lists nothing to strangers; the caller's own list says what is wrong, if anything.
    }
  }
  return ownLists.take(ctx.baseUrl ?? "", ctx.signal, async () => use(await fetchList(ctx, ctx.signal)));
}
