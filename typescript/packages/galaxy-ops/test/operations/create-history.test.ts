import { describe, it, expect } from "vitest";
import { createHistoryOp, createHistory } from "../../src/operations/create-history";
import { runWithEnvelope } from "../../src/operations/registry";
import { mockClient } from "../util/mock-client";
import { DEFAULT_POLL } from "../../src/context";
import type { GalaxyContext } from "../../src/context";

const ctxWith = (client: any): GalaxyContext => ({ client, poll: DEFAULT_POLL });

describe("create_history", () => {
  it("is a write op and posts the name", async () => {
    expect(createHistoryOp.readOnly).toBe(false);
    const client = mockClient({
      POST: (path, init) => {
        expect(path).toBe("/api/histories");
        expect(init.body.name).toBe("My analysis");
        return { data: { id: "h9", name: "My analysis" }, response: { status: 200 } };
      },
    });
    const out = await createHistory({ historyName: "My analysis" }, ctxWith(client));
    expect((out as any).id).toBe("h9");
  });

  it("writes the purpose as the annotation after creating, and keeps the history if that fails", async () => {
    const puts: [string, unknown][] = [];
    const POST = () => ({ data: { id: "h9", name: "A" }, response: { status: 200 } });
    const ok = mockClient({
      POST,
      PUT: (path, init) => {
        puts.push([path.replace("{history_id}", init?.params?.path?.history_id), init?.body]);
        return { data: { id: "h9", annotation: "AI assistant: Heat stress" }, response: { status: 200 } };
      },
    });
    const saved = await runWithEnvelope(createHistoryOp as any, { historyName: "A", purpose: " Heat stress " }, ctxWith(ok));
    expect(puts).toEqual([["/api/histories/h9", { annotation: "AI assistant: Heat stress" }]]);
    expect((saved.data as any).annotation).toBe("AI assistant: Heat stress");
    expect(saved.message).toBe("Created history 'A'. Purpose saved as its annotation.");

    const refused = mockClient({ POST, PUT: () => ({ error: "no", response: { status: 500 } }) });
    const kept = await runWithEnvelope(createHistoryOp as any, { historyName: "A", purpose: "Heat stress" }, ctxWith(refused));
    expect(kept.success).toBe(true);
    expect(kept.message).toBe("Created history 'A'. The purpose could not be saved as its annotation.");
  });

  it.each(["", "  "])("takes an empty purpose %j as none", async (purpose) => {
    let wrote = false;
    const client = mockClient({
      POST: () => ({ data: { id: "h9", name: "A" }, response: { status: 200 } }),
      PUT: () => {
        wrote = true;
        return { data: {}, response: { status: 200 } };
      },
    });
    const out = await runWithEnvelope(createHistoryOp as any, { historyName: "A", purpose }, ctxWith(client));
    expect(wrote).toBe(false);
    expect(out.message).toBe("Created history 'A'");
  });
});
