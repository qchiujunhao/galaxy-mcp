import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGalaxyContext } from "../src/context";
import { searchToolsByKeywords } from "../src/operations/search-tools-by-keywords";
import { searchToolsByName } from "../src/operations/search-tools-by-name";
import { __resetToolListsForTest, withToolList } from "../src/tool-list";

const row = (id: string, extra = {}) => ({ id, name: id, ...extra });
const ids = (tools: { id: string }[]) => tools.map((tool) => tool.id);
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

/** A Galaxy with a public list, more for the key "member", and one hidden tool. */
function galaxy(baseUrl = "https://galaxy.example") {
  const state = { public: [row("cat1")], member: [row("cat1"), row("licensed")], open: true };
  const asked: string[] = [];
  const held: (() => void)[] = [];
  let hold = false;
  const fetchImpl = (async (request: Request) => {
    const key = request.headers.get("x-api-key");
    const { pathname } = new URL(request.url);
    asked.push(`${key ?? "nobody"} ${pathname}`);
    if (hold) await new Promise<void>((resolve) => held.push(resolve));
    if (pathname === "/api/tools/old") return Response.json(row("old", { hidden: true }));
    if (pathname !== "/api/tools") return Response.json(row(pathname.slice("/api/tools/".length), { hidden: "" }));
    if (!key && !state.open) return Response.json({ err_msg: "sign in" }, { status: 403 });
    return Response.json(key === "member" ? state.member : state.public);
  }) as typeof fetch;
  const as = (apiKey: string, signal?: AbortSignal) =>
    createGalaxyContext({ baseUrl, apiKey, fetchImpl, signal });
  return { state, asked, held, as, holdReplies: (on: boolean) => { hold = on; } };
}

describe("withToolList", () => {
  beforeEach(() => __resetToolListsForTest());
  afterEach(() => vi.useRealTimers());

  it("asks for the public list once, without a key, for every caller", async () => {
    const { asked, as } = galaxy();
    const answers = await Promise.all(["a", "b", "c"].map((key) => withToolList(as(key), ["cat1"], [], ids)));
    expect(answers).toEqual([["cat1"], ["cat1"], ["cat1"]]);
    expect(asked).toEqual(["nobody /api/tools"]);
  });

  it("gives a restricted tool only to those whose own list holds it", async () => {
    const { as } = galaxy();
    expect(await withToolList(as("member"), ["cat1", "licensed"], [], ids)).toEqual(["cat1", "licensed"]);
    expect(await withToolList(as("other"), ["cat1", "licensed"], [], ids)).toEqual(["cat1"]);
  });

  it("asks once about a tool the server hides", async () => {
    const { asked, as } = galaxy();
    for (let call = 0; call < 3; call++) await withToolList(as("a"), ["cat1", "old"], [], ids);
    expect(asked).toEqual(["nobody /api/tools", "a /api/tools/old"]);
  });

  it("finds a tool installed since, and renews the public list after an hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { state, asked, as } = galaxy();
    await withToolList(as("a"), ["cat1"], [], ids);
    state.public = [row("cat1"), row("new")];
    expect(await withToolList(as("a"), ["new"], [], ids)).toEqual(["cat1", "new"]);
    expect(asked.at(-1)).toBe("a /api/tools");
    vi.setSystemTime(Date.now() + 60 * 60 * 1000);
    await Promise.all([withToolList(as("a"), ["new"], [], ids), withToolList(as("b"), ["new"], [], ids)]);
    expect(asked.slice(3)).toEqual(["nobody /api/tools"]);
  });

  it("uses the caller's own list where strangers get none, and when the search found nothing", async () => {
    const { state, asked, as } = galaxy();
    expect(await withToolList(as("member"), null, [], ids)).toEqual(["cat1", "licensed"]);
    state.open = false;
    expect(await withToolList(as("member"), ["cat1"], [], ids)).toEqual(["cat1", "licensed"]);
    state.open = true;
    await withToolList(as("a"), ["cat1"], [], ids);
    expect(asked).toEqual(["member /api/tools", "nobody /api/tools", "member /api/tools", "nobody /api/tools"]);
  });

  it("holds two own lists at once; a cancelled caller leaves the line", async () => {
    const { asked, held, as, holdReplies } = galaxy();
    holdReplies(true);
    const cancel = new AbortController();
    const calls = [as("a"), as("b"), as("c", cancel.signal), as("d")].map((ctx) => withToolList(ctx, null, [], ids));
    await settle();
    expect(asked).toEqual(["a /api/tools", "b /api/tools"]);
    cancel.abort(new Error("stopped"));
    await expect(calls[2]).rejects.toThrow("stopped");
    held[0]!();
    await settle();
    expect(asked.at(-1)).toBe("d /api/tools");
    held.slice(1).forEach((reply) => reply());
    expect(await calls[3]).toEqual(["cat1"]);
  });

  it("keeps the lists of two servers apart, and frees a place after a failed request", async () => {
    const one = galaxy("https://one.example");
    const two = galaxy("https://two.example");
    two.state.public = [row("other")];
    expect(await withToolList(one.as("a"), ["cat1"], [], ids)).toEqual(["cat1"]);
    expect(await withToolList(two.as("a"), ["other"], [], ids)).toEqual(["other"]);

    two.state.open = false;
    for (let call = 0; call < 3; call++) {
      await expect(withToolList(two.as(""), null, [], ids)).rejects.toThrow();
    }
  });
});

describe("the tool searches", () => {
  beforeEach(() => __resetToolListsForTest());

  /** A Galaxy whose search finds only cat1, and whose administrator also sees a data manager. */
  function searchable() {
    const rows = [row("cat1", { description: "Concatenate" })];
    const asked: string[] = [];
    const fetchImpl = (async (request: Request) => {
      const key = request.headers.get("x-api-key") ?? "nobody";
      const { pathname, search, searchParams } = new URL(request.url);
      asked.push(`${key} ${pathname}${search}`);
      if (searchParams.has("q")) return Response.json(["cat1"]);
      if (pathname === "/api/tools") return Response.json(key === "admin" ? [...rows, row("cat_manager")] : rows);
      if (pathname === "/api/tools/cat_manager" && key === "admin") return Response.json(row("cat_manager", { hidden: "" }));
      return Response.json({ err_msg: "no such tool" }, { status: 404 });
    }) as typeof fetch;
    const as = (apiKey: string) => createGalaxyContext({ baseUrl: "https://galaxy.example", apiKey, fetchImpl });
    return { asked, as };
  }

  it("share one public list between callers", async () => {
    const { asked, as } = searchable();
    const byName = await searchToolsByName({ query: "concatenate files" }, as("a"));
    const byKeywords = await searchToolsByKeywords({ keywords: ["concatenate files"] }, as("b"));
    expect(byName.items.map(({ id }) => id)).toEqual(["cat1"]);
    expect(byKeywords.items.map(({ id }) => id)).toEqual(["cat1"]);
    expect(asked.filter((line) => line.includes("in_panel"))).toEqual(["nobody /api/tools?in_panel=false"]);
  });

  it("find a tool by its ID where only the caller's own list holds it", async () => {
    const { asked, as } = searchable();
    const found = async (key: string) =>
      (await searchToolsByName({ query: "cat_manager" }, as(key))).items.map(({ id }) => id);
    expect(await found("a")).toEqual(["cat1"]);
    expect(await found("admin")).toEqual(["cat_manager", "cat1"]);
    // Text that is no ID is not asked for: it could climb out of the path, or reload a tool.
    const shed = "toolshed.g2.bx.psu.edu/repos/iuc/cat/cat";
    for (const query of ["..", "../histories", "cat1/reload", `${shed}/reload`, `${shed}/1.0/reload`]) {
      await searchToolsByName({ query }, as("a"));
    }
    expect(asked.filter((line) => !line.includes("?"))).toEqual(["a /api/tools/cat_manager", "admin /api/tools/cat_manager"]);
    await searchToolsByName({ query: `${shed}/1.0+galaxy0` }, as("a"));
    expect(asked.at(-1)).toBe(`a /api/tools/${shed}/1.0+galaxy0`);
  });
});
