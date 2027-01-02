import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGalaxyContext } from "../src/context";
import { searchToolsByKeywords } from "../src/operations/search-tools-by-keywords";
import { searchToolsByName } from "../src/operations/search-tools-by-name";
import { __resetToolListsForTest, withToolList } from "../src/tool-list";

const row = (id: string, extra = {}) => ({ id, name: id, ...extra });
const ids = ({ tools }: { tools: { id: string }[] }) => tools.map((tool) => tool.id);

/** A Galaxy with a public list, more for the key "member", and one hidden tool. */
function galaxy(baseUrl = "https://galaxy.example") {
  const state = { public: [row("cat1")], member: [row("cat1"), row("licensed")], open: true };
  const asked: string[] = [];
  const fetchImpl = (async (request: Request) => {
    const key = request.headers.get("x-api-key");
    const { pathname } = new URL(request.url);
    asked.push(`${key ?? "nobody"} ${pathname}`);
    if (pathname === "/api/tools/old") return Response.json(row("old", { hidden: true }));
    if (pathname !== "/api/tools") return Response.json(row(pathname.slice("/api/tools/".length), { hidden: "" }));
    if (!key && !state.open) return Response.json({ err_msg: "sign in" }, { status: 403 });
    return Response.json(key === "member" ? state.member : state.public);
  }) as typeof fetch;
  const as = (apiKey: string) => createGalaxyContext({ baseUrl, apiKey, fetchImpl });
  return { state, asked, as };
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
    // One caller waits for the new list; the old one serves the other.
    const during = await Promise.all(["a", "b"].map((key) => withToolList(as(key), ["cat1"], [], ids)));
    expect(during).toEqual([["cat1", "new"], ["cat1"]]);
    expect(await withToolList(as("b"), ["cat1"], [], ids)).toEqual(["cat1", "new"]);
    expect(asked.slice(3)).toEqual(["nobody /api/tools"]);
  });

  it("does not take a restricted tool for a public one with the same short name", async () => {
    const { state, as } = galaxy();
    const shed = "toolshed.g2.bx.psu.edu/repos/devteam/fastqc/fastqc/0.74+galaxy0";
    state.public = [row(shed)];
    state.member = [row(shed), row("fastqc")];
    expect(await withToolList(as("member"), ["fastqc"], [], ids)).toEqual([shed, "fastqc"]);
  });

  it("asks a server that lists nothing to strangers once a minute", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { state, asked, as } = galaxy();
    state.open = false;
    for (let call = 0; call < 3; call++) await withToolList(as("member"), ["cat1"], [], ids);
    expect(asked.filter((line) => line.startsWith("nobody"))).toHaveLength(1);
    vi.setSystemTime(Date.now() + 60 * 1000);
    await withToolList(as("member"), ["cat1"], [], ids);
    expect(asked.filter((line) => line.startsWith("nobody"))).toHaveLength(2);
  });

  it("does not blame the server when the caller that fetches the list leaves", async () => {
    const { asked, as } = galaxy();
    const gone = { ...as("a"), signal: AbortSignal.abort() };
    const left = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(gone.signal);
    await withToolList(gone, ["cat1"], [], ids);
    left.mockRestore();
    await withToolList(as("b"), ["cat1"], [], ids);
    expect(asked.at(-1)).toBe("nobody /api/tools");
  });

  it("uses the caller's own list where strangers get none, and when the search found nothing", async () => {
    const { state, asked, as } = galaxy();
    expect(await withToolList(as("member"), null, [], ids)).toEqual(["cat1", "licensed"]);
    state.open = false;
    expect(await withToolList(as("member"), ["cat1"], [], ids)).toEqual(["cat1", "licensed"]);
    expect(asked).toEqual(["member /api/tools", "nobody /api/tools", "member /api/tools"]);
  });

  it("keeps six servers' lists at most, until one expires", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const servers = Array.from({ length: 7 }, (_, n) => galaxy(`https://g${n}.example`));
    await Promise.all(servers.map(({ as }) => withToolList(as("a"), ["cat1"], [], ids)));
    await Promise.all(servers.map(({ as }) => withToolList(as("a"), ["cat1"], [], ids)));
    expect(servers.slice(0, 6).every(({ asked }) => asked.length === 1)).toBe(true);
    expect(servers[6]!.asked).toEqual(["a /api/tools", "a /api/tools"]);
    vi.setSystemTime(Date.now() + 60 * 60 * 1000);
    await withToolList(servers[6]!.as("a"), ["cat1"], [], ids);
    expect(servers[6]!.asked.at(-1)).toBe("nobody /api/tools");
  });

  it("gives no place to a server that lists nothing to strangers", async () => {
    const closed = Array.from({ length: 6 }, (_, n) => galaxy(`https://g${n}.example`));
    for (const { state, as } of closed) {
      state.open = false;
      await withToolList(as("a"), ["cat1"], [], ids);
    }
    const { asked, as } = galaxy();
    await withToolList(as("a"), ["cat1"], [], ids);
    expect(asked).toEqual(["nobody /api/tools"]);
  });

  it("keeps the lists of two servers apart", async () => {
    const one = galaxy("https://one.example");
    const two = galaxy("https://two.example");
    two.state.public = [row("other")];
    expect(await withToolList(one.as("a"), ["cat1"], [], ids)).toEqual(["cat1"]);
    expect(await withToolList(two.as("a"), ["other"], [], ids)).toEqual(["other"]);
    expect([...one.asked, ...two.asked]).toEqual(["nobody /api/tools", "nobody /api/tools"]);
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
    // No query becomes part of a path: it could climb out of it, or reload a tool.
    expect(asked.filter((line) => !line.includes("?"))).toEqual([]);
  });
});
