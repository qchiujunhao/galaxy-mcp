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
  /** The IDs on it, and those of tools a search finds although the server hides them. */
  ids: Set<string>;
  /** The forms in which a query names one of its tools: the ID, without its version, short. */
  names: Set<string>;
}

const MAX_AGE_MS = 60 * 60 * 1000;
/** Others wait behind a fetch, so a server that never finishes one must not keep its turn. */
const LIST_TIMEOUT_MS = 60_000;
const publicLists = new Map<string, { list: Promise<PublicList>; until: number }>();
/** A large Galaxy's list is 20 MB of JSON and several times that once parsed. */
const ownLists = new Turns(2);

/** Forget the lists -- for tests only. */
export function __resetToolListsForTest(): void {
  publicLists.clear();
}

async function fetchList(ctx: GalaxyContext, init: object = {}): Promise<ToolListItem[]> {
  const listed = await legacyGet<ToolListItem[]>(ctx, "/api/tools", {
    params: { query: { in_panel: false } },
    signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
    ...init,
  });
  // A 200 carrying something other than a list is Galaxy breaking its contract.
  return Array.isArray(listed) ? listed : [];
}

async function fetchPublicList(ctx: GalaxyContext): Promise<PublicList> {
  const tools = await fetchList(ctx, { headers: { "x-api-key": null }, credentials: "omit" });
  const names = tools.flatMap(({ id }) => [id, toolFamily(id), shortToolId(id)]);
  return { tools, ids: new Set(tools.map(({ id }) => id)), names: new Set(names.map((name) => name.toLowerCase())) };
}

/**
 * The server's public list, asked for without the caller's key and shared by all callers. While it
 * is renewed the old one serves, so only the first callers ever wait for it.
 */
function publicList(ctx: GalaxyContext, server: string): Promise<PublicList> {
  const now = Date.now();
  const kept = publicLists.get(server);
  if (kept && now < kept.until) return kept.list;
  for (const [other, { until }] of publicLists) {
    if (other !== server && now > until + MAX_AGE_MS) publicLists.delete(other);
  }
  const fetching = fetchPublicList(ctx);
  // Stands until the fetch ends, and when that fails: a minute later someone tries again.
  const list = kept?.list ?? fetching;
  publicLists.set(server, { list, until: now + LIST_TIMEOUT_MS });
  fetching.then(
    () => publicLists.set(server, { list: fetching, until: now + MAX_AGE_MS }),
    () => {},
  );
  return list;
}

/** Whether the public list holds every tool found, apart from those the server hides. */
async function holdsAll({ ids }: PublicList, found: string[], ctx: GalaxyContext): Promise<boolean> {
  for (const id of found) {
    if (ids.has(id)) continue;
    const tool = await legacyGet<ToolListItem>(ctx, `/api/tools/${encodeURI(id)}`);
    if (!tool.hidden) return false;
    ids.add(id);
  }
  return true;
}

/** Galaxy's search leaves out data managers, which an administrator finds by their ID. */
const MAY_BE_AN_ID = /^\S*[_/]\S*$/;

/**
 * What `use` makes of the tools to look through for `queries`, given what Galaxy's search found
 * (null: nothing usable).
 *
 * That is the public list when it holds all of them. Otherwise it is the caller's own list: the
 * server restricts a tool to some users, or has installed one since. Callers take turns with
 * these, so that many at once do not fill the memory; `use` is synchronous, so a list is gone
 * before the next is fetched.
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
      const unknownId = queries
        .map((query) => query.trim().toLowerCase())
        .some((query) => MAY_BE_AN_ID.test(query) && !list.names.has(query));
      if (!unknownId && (await holdsAll(list, found, ctx))) return use(list.tools);
    } catch {
      // A server that lists nothing to strangers; the caller's own list says what is wrong, if anything.
    }
  }
  return ownLists.take(ctx.baseUrl ?? "", async () => use(await fetchList(ctx)));
}
