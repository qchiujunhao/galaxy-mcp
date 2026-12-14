import { describe, expect, it } from "vitest";
import { allOperations, getHistoryHeading, getHistoryName, GalaxyError } from "../src/index";
import type { GalaxyContext } from "../src/context";
import { mockClient } from "./util/mock-client";

/** A Galaxy that answers one history read with `history` and the user as `me`, recording what it was asked. */
function galaxy(history: unknown, status = 200, me: unknown = { id: "u1" }) {
  const calls: { path: string; params: unknown }[] = [];
  const ctx = {
    client: mockClient({
      GET: (path, init) => {
        calls.push({ path, params: init?.params });
        if (path === "/api/users/{user_id}") return me ? { data: me, response: { status: 200 } } : { error: { err_msg: "No user" }, response: { status: 500 } };
        if (status !== 200) return { error: { err_msg: "History not found", err_code: status * 1000 + 1 }, response: { status } };
        return { data: history, response: { status: 200 } };
      },
    }),
  } as unknown as GalaxyContext;
  return { ctx, calls };
}

describe("getHistoryName", () => {
  it("reads the history once and returns its name", async () => {
    const { ctx, calls } = galaxy({ id: "h1", name: "RNA-seq run" });
    expect(await getHistoryName("h1", ctx)).toBe("RNA-seq run");
    expect(calls).toEqual([{ path: "/api/histories/{history_id}", params: { path: { history_id: "h1" } } }]);
  });

  it("has no name for a history that has none, and fails as Galaxy does", async () => {
    expect(await getHistoryName("h1", galaxy({ id: "h1", name: "" }).ctx)).toBeUndefined();
    expect(await getHistoryName("h1", galaxy({ id: "h1" }).ctx)).toBeUndefined();
    await expect(getHistoryName("nope", galaxy(null, 404).ctx)).rejects.toBeInstanceOf(GalaxyError);
  });

  it("is not an operation, so it is not a tool", () => {
    expect(allOperations.map((op) => op.name)).not.toContain("get_history_heading");
    expect(allOperations.map((op) => op.name)).not.toContain("get_history_name");
  });
});

describe("getHistoryHeading", () => {
  const own = { id: "h1", name: "RNA-seq run", user_id: "u1", deleted: false, purged: false, archived: false };

  it("reads only the history unless asked about uploads", async () => {
    const { ctx, calls } = galaxy(own);
    expect(await getHistoryHeading("h1", ctx)).toEqual({ name: "RNA-seq run", uploadable: false });
    expect(calls.map((c) => c.path)).toEqual(["/api/histories/{history_id}"]);
  });

  it("takes uploads into the user's own live history", async () => {
    const { ctx, calls } = galaxy(own);
    expect(await getHistoryHeading("h1", ctx, { uploads: true })).toEqual({ name: "RNA-seq run", uploadable: true });
    expect(calls.map((c) => c.path).sort()).toEqual(["/api/histories/{history_id}", "/api/users/{user_id}"]);
  });

  it.each([
    ["someone else's", { user_id: "u2" }],
    ["a deleted", { deleted: true }],
    ["a purged", { purged: true }],
    ["an archived", { archived: true }],
  ])("takes none into %s history", async (_what, change) => {
    expect((await getHistoryHeading("h1", galaxy({ ...own, ...change }).ctx, { uploads: true })).uploadable).toBe(false);
  });

  it("takes none when the user cannot be read, and still names the history", async () => {
    expect(await getHistoryHeading("h1", galaxy(own, 200, null).ctx, { uploads: true })).toEqual({ name: "RNA-seq run", uploadable: false });
  });
});
