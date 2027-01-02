import type { GalaxyContext } from "./context";
import { legacyGet } from "./legacy";
import { pyLower, pyStrip } from "./python-str";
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

/** A server's tool listing, a row per installed version, with what every search looks up in it. */
export interface ToolList {
  tools: ToolListItem[];
  /** Each tool's newest version, by its ID without the version. */
  newest: Map<string, ToolListItem>;
  /** The rows a query names: by a versioned ID that version, by an unversioned or short one the newest. */
  named: Map<string, ToolListItem[]>;
}

/** What a server lists to anyone, signed in or not. */
interface PublicList extends ToolList {
  /** The IDs on it, and those of tools a search finds although the server hides them. */
  ids: Set<string>;
}

const MAX_AGE_MS = 60 * 60 * 1000;
/** Each list takes 20 to 50 MB. Beyond these servers, callers use their own lists. */
const MAX_SERVERS = 6;
/** Others wait behind a fetch, so a server that never finishes one must not keep its turn. */
const LIST_TIMEOUT_MS = 60_000;
interface PublicEntry {
  list?: PublicList;
  /** The time until which the list, or its absence, stands. */
  until: number;
  fetching?: Promise<PublicList> | undefined;
}
const publicLists = new Map<string, PublicEntry>();
/**
 * So that many callers at once do not fill the memory: a large Galaxy's list is 20 MB of JSON.
 * Two for one server, so that one that does not answer leaves the others a turn.
 */
const serverTurns = new Turns(2);
const allTurns = new Turns(3);
const download = <R>(server: string, task: () => Promise<R>): Promise<R> =>
  serverTurns.take(server, () => allTurns.take("", task));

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

function indexTools(tools: ToolListItem[]): ToolList {
  const newest = new Map<string, ToolListItem>();
  for (const tool of tools) {
    if (!tool.id) continue;
    const family = toolFamily(tool.id);
    const versions = Array.isArray(tool.versions) ? tool.versions : [];
    if (!newest.has(family) || (versions.length > 0 && tool.version === versions[versions.length - 1])) {
      newest.set(family, tool);
    }
  }
  const named = new Map<string, ToolListItem[]>();
  const name = (as: string, tool: ToolListItem) => {
    const key = pyLower(as);
    named.set(key, [...(named.get(key) ?? []), tool]);
  };
  for (const tool of tools) {
    if (tool.id) name(tool.id, newest.get(tool.id) ?? tool);
  }
  for (const [family, tool] of newest) {
    for (const as of new Set([shortToolId(tool.id), family])) name(as, tool);
  }
  return { tools, newest, named };
}

async function fetchPublicList(ctx: GalaxyContext): Promise<PublicList> {
  const tools = await fetchList(ctx, { headers: { "x-api-key": null }, credentials: "omit" });
  return { ...indexTools(tools), ids: new Set(tools.map(({ id }) => id)) };
}

/** Whether one more list may be kept, without those that have expired if need be. */
function makeRoom(): boolean {
  const kept = [...publicLists].filter(([, { list, fetching }]) => list || fetching);
  if (kept.length < MAX_SERVERS) return true;
  const expired = kept.filter(([, { until, fetching }]) => !fetching && Date.now() >= until);
  for (const [server] of expired) publicLists.delete(server);
  return expired.length > 0;
}

/**
 * The server's public list, asked for without the caller's key and shared by all callers. One
 * caller renews it after an hour; the old one serves the others meanwhile, and stays when the
 * renewal fails. That caller waits, because its requests may end with it.
 */
async function publicList(ctx: GalaxyContext, server: string): Promise<PublicList | undefined> {
  const entry = publicLists.get(server) ?? { until: 0 };
  publicLists.set(server, entry);
  if (Date.now() < entry.until) return entry.list;
  if (entry.fetching) return entry.list ?? entry.fetching;
  if (!entry.list && !makeRoom()) return undefined;
  entry.fetching = download(server, () => fetchPublicList(ctx));
  try {
    entry.list = await entry.fetching;
    entry.until = Date.now() + MAX_AGE_MS;
  } catch {
    // A server that lists nothing to strangers, or is down. A caller that left says neither.
    if (!ctx.signal?.aborted) entry.until = Date.now() + LIST_TIMEOUT_MS;
  }
  entry.fetching = undefined;
  return entry.list;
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

/**
 * Galaxy's search leaves out data managers, which an administrator finds by their ID. One without
 * `_` or `/` is missed: plain words would all have to be looked up.
 */
const MAY_BE_AN_ID = /^\S*[_/]\S*$/;

/**
 * What `use` makes of the tools to look through for `queries`, given what Galaxy's search found
 * (null: nothing usable).
 *
 * That is the public list when it holds all of them. Otherwise it is the caller's own list: the
 * server restricts a tool to some users, or has installed one since. `use` is synchronous, so that
 * list is gone before the next is fetched.
 */
export async function withToolList<R>(
  ctx: GalaxyContext,
  found: string[] | null,
  queries: string[],
  use: (list: ToolList) => R,
): Promise<R> {
  if (found && ctx.baseUrl) {
    try {
      const list = await publicList(ctx, ctx.baseUrl);
      const unknownId = queries
        .map((query) => pyStrip(pyLower(query)))
        .some((query) => MAY_BE_AN_ID.test(query) && !list?.named.has(query));
      if (list && !unknownId && (await holdsAll(list, found, ctx))) return use(list);
    } catch {
      // The caller's own list says what is wrong, if anything.
    }
  }
  return download(ctx.baseUrl ?? "", async () => use(indexTools(await fetchList(ctx))));
}
