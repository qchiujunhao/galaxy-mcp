import { describe, it, expect } from "vitest";
import { getHistoriesOp, getHistories } from "../../src/operations/get-histories";
import { mockClient } from "../util/mock-client";
import { runWithEnvelope } from "../../src/operations/registry";
import { OUTPUT_BUDGET_BYTES } from "../../src/operations/pagination";
import { DEFAULT_POLL } from "../../src/context";
import type { GalaxyContext } from "../../src/context";

type Row = { id: string; name: string };
const ctxWith = (client: any): GalaxyContext => ({ client, poll: DEFAULT_POLL });

/**
 * A Galaxy whose user has these histories, most recently created first. The index filters by
 * the q/qv pair before it cuts the window, returns only `keys` when asked to, and sends no
 * total; the count takes no filter. `asked` collects each request.
 */
const serving = (rows: Row[], asked: [string, unknown?][] = []) =>
  mockClient({
    GET: (path, init) => {
      const query = init?.params.query;
      asked.push(query ? [path, query] : [path]);
      if (path === "/api/histories/count") return { data: rows.length, response: { status: 200 } };
      expect(path).toBe("/api/histories");
      const matching = query.q ? rows.filter((row) => row[query.q[0] as keyof Row] === query.qv[0]) : rows;
      const offset = query.offset ?? 0;
      const page = matching.slice(offset, query.limit === undefined ? undefined : offset + query.limit);
      return { data: query.keys === "id" ? page.map(({ id }) => ({ id })) : page, response: { status: 200 } };
    },
  });
const named = (names: string[]) => names.map((name, k) => ({ id: `h${k + 1}`, name }));
const many = (count: number) => named(Array.from({ length: count }, (_, k) => `History ${k + 1}`));
const envelope = (input: object, client: any) =>
  runWithEnvelope(getHistoriesOp as never, { limit: 100, offset: 0, ...input } as never, ctxWith(client));

describe("get_histories", () => {
  it("asks Galaxy for the page and for the count, not for every history", async () => {
    const asked: [string, unknown?][] = [];
    const out = await getHistories({ limit: 2 }, ctxWith(serving(many(3), asked)));
    expect(asked).toEqual([["/api/histories", { limit: 2, offset: 0 }], ["/api/histories/count"]]);
    expect(out.items.map((h: any) => h.id)).toEqual(["h1", "h2"]);
    expect(out.pagination).toMatchObject({ total: 3, returned: 2, hasNext: true, nextOffset: 2 });
  });

  it("returns a page of 100 when no limit was asked for", async () => {
    expect(getHistoriesOp.input.limit.parse(undefined)).toBe(100);
    const out = await getHistories({}, ctxWith(serving(many(250))));
    expect(out.items).toHaveLength(100);
    expect(out.pagination).toMatchObject({ total: 250, limit: 100, hasNext: true, nextOffset: 100 });
  });

  it("asks for no count when a short page already says where the list ends", async () => {
    const asked: [string, unknown?][] = [];
    const out = await getHistories({ limit: 2, offset: 2 }, ctxWith(serving(many(3), asked)));
    expect(out.pagination).toMatchObject({ total: 3, returned: 1, hasNext: false });
    expect(asked).toHaveLength(1);
  });

  it("asks for the count when the page is past the end, and takes zero for an answer", async () => {
    const out = await getHistories({ offset: 10 }, ctxWith(serving(many(3))));
    expect(out.pagination).toMatchObject({ total: 3, returned: 0, hasNext: false });
    const none = await getHistories({ offset: 10 }, ctxWith(serving([])));
    expect(none.pagination).toMatchObject({ total: 0, returned: 0, hasNext: false });
  });

  it("has Galaxy filter the exact name, and counts the matches by their ids", async () => {
    const asked: [string, unknown?][] = [];
    const out = await getHistories({ name: "alpha", limit: 1 }, ctxWith(serving(named(["beta", "alpha", "alpha"]), asked)));
    expect(asked).toEqual([
      ["/api/histories", { q: ["name"], qv: ["alpha"], limit: 1, offset: 0 }],
      ["/api/histories", { q: ["name"], qv: ["alpha"], keys: "id" }],
    ]);
    expect(out.items.map((h: any) => h.id)).toEqual(["h2"]);
    expect(out.pagination).toMatchObject({ total: 2, hasNext: true, nextOffset: 1 });
  });

  it("is a filter for the histories named \"\", of which there are none", async () => {
    const asked: [string, unknown?][] = [];
    const client = serving(named(["alpha", "beta"]), asked);
    expect((await getHistories({ name: "" }, ctxWith(client))).items).toEqual([]);
    expect(asked[0]).toEqual(["/api/histories", { q: ["name"], qv: [""], limit: 100, offset: 0 }]);
    expect((await getHistories({ name: null }, ctxWith(client))).items).toHaveLength(2);
  });

  it("ends a filtered walk rather than offering a page that is not there", async () => {
    const client = serving(named(["alpha", "beta", "alpha", "alpha"]));
    let offset = 0;
    const seen: string[] = [];
    for (let page = 0; page < 5; page += 1) {
      const out = await getHistories({ name: "alpha", limit: 2, offset }, ctxWith(client));
      seen.push(...out.items.map((h: any) => h.id));
      if (!out.pagination.hasNext) {
        expect(seen).toEqual(["h1", "h3", "h4"]);
        return;
      }
      offset = out.pagination.nextOffset!;
    }
    throw new Error("a filtered walk never reached its last page");
  });

  it("refuses a window that is not one, before it asks Galaxy anything", async () => {
    const asked: [string, unknown?][] = [];
    const client = serving(many(3), asked);
    await expect(getHistories({ limit: 0 }, ctxWith(client))).rejects.toThrow("limit must be at least 1 (got 0)");
    await expect(getHistories({ offset: -1 }, ctxWith(client))).rejects.toThrow("offset must be 0 or greater (got -1)");
    expect(asked).toEqual([]);
  });

  it("refuses a reply that is not a list, or a count that is not a number", async () => {
    const page = { err_msg: "no", err_code: 0 };
    const listless = mockClient({ GET: () => ({ data: page, response: { status: 200 } }) });
    expect((await envelope({}, listless)).message).toBe(
      "Failed to get histories: the history index did not return a list. Check your connection to Galaxy and that you have permission to view histories.",
    );
    const countless = mockClient({
      GET: (path) => ({ data: path === "/api/histories" ? many(1) : page, response: { status: 200 } }),
    });
    expect((await envelope({ limit: 1 }, countless)).message).toContain("the history count is not a number");
    const idless = mockClient({
      GET: (_path, init) => ({ data: init.params.query.keys ? page : many(1), response: { status: 200 } }),
    });
    expect((await envelope({ limit: 1, name: "History 1" }, idless)).message).toContain("did not return a list");
  });

  it("cuts a page to the output budget, and the walk still sees every history once", async () => {
    const rows = many(130).map((row) => ({ ...row, annotation: "\u6ce8\u91c8\u3002".repeat(120) }));
    const client = serving(rows);
    const seen: string[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const result: any = await envelope({ offset }, client);
      expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThanOrEqual(OUTPUT_BUDGET_BYTES);
      expect(result.pagination.total_items).toBe(130);
      if (offset === 0) expect(result.pagination.helper_text).toContain("cut short to fit the output budget");
      seen.push(...result.data.map((h: Row) => h.id));
      offset = result.pagination.next_offset;
    }
    expect(seen).toEqual(rows.map((row) => row.id));
  });

  it("handles a user with no histories", async () => {
    const out = await getHistories({}, ctxWith(serving([])));
    expect(out.items).toEqual([]);
    expect(out.pagination).toMatchObject({ total: 0, hasNext: false });
  });
});
