import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createGalaxyContext } from "@galaxyproject/galaxy-ops";
import { cardPage, galaxyLabel } from "../src/apps/card-page";
import {
  DATASETS_CARD_URI,
  HISTORIES_CARD_URI,
  HISTORY_CARD_URI,
  RUN_STATUS_CARD_URI,
  datasetsCard,
  historiesCard,
  historyCard,
  runStatusCard,
} from "../src/apps/cards";
import { buildServer, toolNames } from "../src/server";
import { readFileSync } from "node:fs";
import { manualClock, runCard } from "./card-host";

const histories = [
  { id: "h1", name: "RNA-seq", count: 4, update_time: "2026-10-21T12:00:00.000000" },
  { id: "h2", name: "ChIP-seq", count: 9, update_time: "2026-10-20T12:00:00.000000" },
];
const contents = [
  { id: "d1", hid: 1, name: "reads.fastq", history_content_type: "dataset", extension: "fastqsanger", state: "ok" },
  { id: "c1", hid: 2, name: "samples", history_content_type: "dataset_collection", collection_type: "list", element_count: 3 },
];
const detailed = [
  { id: "d1", hid: 1, name: "reads.fastq", history_content_type: "dataset", extension: "fastqsanger", state: "ok", accessible: true, file_size: 2048 },
  { id: "d2", hid: 5, name: "counts.tsv", history_content_type: "dataset", extension: "tabular", state: "ok", accessible: true, file_size: 4096 },
];
// A Galaxy that only knows its history list and one history's contents.
const ctx = createGalaxyContext({
  baseUrl: "http://galaxy.invalid",
  apiKey: "k",
  fetchImpl: async (request) => {
    const url = new URL(request instanceof Request ? request.url : String(request));
    if (url.pathname === "/api/histories") return Response.json(histories);
    if (url.pathname === "/api/histories/h1/contents" && url.searchParams.get("q") === "type_id-in") {
      // Only the asked-for items of this history, in Galaxy's own order.
      const asked = url.searchParams.get("qv")!.split(",");
      return Response.json(detailed.filter((item) => asked.includes(`dataset-${item.id}`)));
    }
    // h9 lists its contents like h1 but will not give its own record, and so not its name.
    if (/^\/api\/histories\/h[19]\/contents$/.test(url.pathname)) return Response.json({ contents, stats: { total_matches: contents.length } });
    if (url.pathname === "/api/histories/h1") return Response.json({ id: "h1", name: "RNA-seq run" });
    return new Response("not found", { status: 404 });
  },
});

async function connect(apps: boolean): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await buildServer(ctx, { apps }).connect(serverSide);
  const client = new Client({ name: "apps-test", version: "0" });
  await client.connect(clientSide);
  return client;
}

describe("MCP Apps cards", () => {
  it("are off by default, so the tools are the operations and nothing else", async () => {
    const client = await connect(false);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(toolNames().sort());
    expect(tools.some((t) => t._meta)).toBe(false);
    expect(client.getServerCapabilities()?.resources).toBeUndefined();
  });

  it("add a show_* tool beside each read, pointing at its card, and change nothing else", async () => {
    const off = (await (await connect(false)).listTools()).tools;
    const { tools } = await (await connect(true)).listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...toolNames(), "show_datasets", "show_histories", "show_history", "show_run_status"].sort());
    // The one difference: tools the cards do not call are kept to the model (see the next test).
    const withoutVisibility = tools.filter((t) => !t.name.startsWith("show_")).map(({ _meta, ...rest }) => {
      const { visibility: _v, ...ui } = ((_meta?.ui ?? {}) as Record<string, unknown>);
      return Object.keys(ui).length ? { ...rest, _meta: { ...(_meta as object), ui } } : rest;
    });
    expect(withoutVisibility).toEqual(off);
    for (const [show, read, uri] of [
      ["show_histories", "get_histories", HISTORIES_CARD_URI],
      ["show_history", "get_history_contents", HISTORY_CARD_URI],
      ["show_run_status", "get_run_status", RUN_STATUS_CARD_URI],
    ] as const) {
      const shown = tools.find((t) => t.name === show)!;
      const plain = tools.find((t) => t.name === read)!;
      expect(shown._meta).toEqual({ ui: { resourceUri: uri, visibility: ["model"] } });
      expect(shown.inputSchema).toEqual(plain.inputSchema);
      expect(shown.annotations).toEqual(plain.annotations);
      expect(shown.description).toContain(`use ${read}, which shows nothing`);
      expect(shown.description).toContain(plain.description!);
    }
  });

  it("let a card's frame call only the reads it pages through, keeping every other tool to the model", async () => {
    const { tools } = await (await connect(true)).listTools();
    const visibility = (name: string) => (tools.find((t) => t.name === name)!._meta?.ui as { visibility?: string[] } | undefined)?.visibility;
    const callable = ["get_histories", "get_history_contents", "get_run_status", "show_datasets"];
    for (const name of callable) expect(visibility(name), name).toBeUndefined();
    // Those four are what the cards' own definitions name, which is where the server reads them from.
    const named = [historiesCard, historyCard, datasetsCard, runStatusCard].flatMap((card) => [card.pageTool, card.openTool]).filter(Boolean);
    expect([...new Set(named)].sort()).toEqual(callable);
    for (const tool of tools.filter((t) => !callable.includes(t.name))) {
      expect(visibility(tool.name), tool.name).toEqual(["model"]);
    }
    expect(visibility("run_tool")).toEqual(["model"]);
    expect(tools.find((t) => t.name === "show_history")!._meta).toEqual({ ui: { resourceUri: HISTORY_CARD_URI, visibility: ["model"] } });
    // With the cards off nothing is advertised differently.
    expect((await (await connect(false)).listTools()).tools.some((t) => t._meta)).toBe(false);
  });

  it("serve each card as an MCP App", async () => {
    const client = await connect(true);
    for (const card of [historiesCard, historyCard, datasetsCard, runStatusCard]) {
      const { contents: served } = await client.readResource({ uri: card.uri });
      // Each page names the Galaxy this server is over.
      expect(served).toEqual([expect.objectContaining({ uri: card.uri, mimeType: "text/html;profile=mcp-app", text: cardPage(card, "galaxy.invalid") })]);
    }
  });

  it("name a Galaxy by its host and the path it is served under", () => {
    expect(galaxyLabel("https://usegalaxy.org/")).toBe("usegalaxy.org");
    expect(galaxyLabel("https://example.org:8443/galaxy/")).toBe("example.org:8443/galaxy");
    expect(galaxyLabel("not a url")).toBeUndefined();
    expect(galaxyLabel(undefined)).toBeUndefined();
  });

  it("answer each show_* call as its read, show_history with the history's name beside it", async () => {
    const client = await connect(true);
    const envelope = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).toBeFalsy();
      return JSON.parse((result.content as { text: string }[])[0]!.text);
    };
    expect(await envelope("show_histories", { limit: 1, offset: 0 })).toEqual(await envelope("get_histories", { limit: 1, offset: 0 }));
    const read = await envelope("get_history_contents", { history_id: "h1", limit: 5 });
    expect(await envelope("show_history", { history_id: "h1", limit: 5 })).toEqual({ ...read, data: { ...read.data, history_name: "RNA-seq run" } });
    // A history that will not give its name is still shown.
    expect(await envelope("show_history", { history_id: "h9", limit: 5 })).toEqual(await envelope("get_history_contents", { history_id: "h9", limit: 5 }));
  });

  it("each carry a script that parses", () => {
    for (const card of [historiesCard, historyCard, datasetsCard]) {
      const script = cardPage(card).match(/<script>([\s\S]*)<\/script>/)![1]!;
      expect(() => new Function(script)).not.toThrow();
    }
  });
});

describe("show_datasets", () => {
  it("shows the chosen datasets in the order chosen, and says which did not come back", async () => {
    const client = await connect(true);
    const tool = (await client.listTools()).tools.find((t) => t.name === "show_datasets")!;
    expect(tool._meta).toEqual({ ui: { resourceUri: DATASETS_CARD_URI } });
    expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false });

    const shown = await client.callTool({
      name: "show_datasets",
      arguments: { history_id: "h1", dataset_ids: ["d2", "gone", "d1"], caption: "Inputs for the next step" },
    });
    const answer = JSON.parse((shown.content as { text: string }[])[0]!.text);
    expect(answer).toMatchObject({ success: true, message: "Showing 2 of 3 selected datasets", count: 3 });
    expect(answer.data.caption).toBe("Inputs for the next step");
    expect(answer.data.selected.map((s: { id: string; status: string }) => [s.id, s.status])).toEqual([
      ["d2", "available"],
      ["gone", "unavailable"],
      ["d1", "available"],
    ]);
  });

  it("refuses an empty or oversized selection, and reports Galaxy's errors", async () => {
    const client = await connect(true);
    for (const dataset_ids of [[], Array.from({ length: 21 }, (_, i) => `d${i}`)]) {
      const refused = await client.callTool({ name: "show_datasets", arguments: { history_id: "h1", dataset_ids } });
      expect(refused.isError).toBe(true);
    }
    const missing = await client.callTool({ name: "show_datasets", arguments: { history_id: "nope", dataset_ids: ["d1"] } });
    expect(missing.isError).toBe(true);
    expect(JSON.stringify(missing.content)).toContain("Failed to show datasets");
  });
});

describe("the datasets card", () => {
  it("heads the selection with what came back, labels the caption as the assistant's, and fetches nothing more", async () => {
    const card = runCard(cardPage(datasetsCard));
    await card.initialize();
    const selected = [
      { id: "d2", status: "available", dataset: detailed[1] },
      { id: "gone", status: "unavailable" },
      { id: "d9", status: "inaccessible", dataset: { id: "d9", hid: 9, name: "private.bam" } },
    ];
    await card.open({ history_id: "h1" }, { history_id: "h1", selected, available: 1, caption: "Inputs for the next step" }, null);
    expect(card.scope()).toBe("Chosen by the assistant \u00b7 2 unavailable \u00b7 Showing 3 of 3");
    expect(card.root.text).toContain("Assistant noteInputs for the next step");
    expect(card.rows()).toEqual(["counts.tsv", "gone", "private.bam"]);
    // Galaxy's number for the datasets it returned a record of; the one it did not has none.
    expect(card.numbers()).toEqual(["5:", "9:"]);
    expect(card.root.text).toContain("Not available in this history");
    expect(card.root.text).toContain("You do not have access to this dataset");
    expect(card.button("Show more")).toBeUndefined();
  });
});

describe("the history card", () => {
  it("names its scope from the arguments it was opened with", async () => {
    const card = runCard(cardPage(historyCard));
    await card.initialize();
    await card.open({ history_id: "h1", visible: false, order: "create_time-dsc" }, { history_id: "h1", contents }, { total_items: 2, has_next: false, next_offset: null });
    expect(card.scope()).toBe("Including hidden items · Sorted by creation time, newest first · Showing 2 of 2");
  });

  it("names every order get_history_contents takes, except the default order by number", async () => {
    const client = await connect(true);
    const tool = (await client.listTools()).tools.find((t) => t.name === "get_history_contents")!;
    const orders = (tool.inputSchema.properties as Record<string, { enum?: string[] }>).order!.enum!;
    const captions: Record<string, string> = {
      "hid-asc": "",
      "hid-dsc": "",
      "create_time-asc": "Sorted by creation time, oldest first",
      "create_time-dsc": "Sorted by creation time, newest first",
      "update_time-asc": "Sorted by update time, oldest first",
      "update_time-dsc": "Sorted by update time, newest first",
      "name-asc": "Sorted by name",
      "name-dsc": "Sorted by name, Z to A",
      "extension-asc": "Sorted by format",
      "extension-dsc": "Sorted by format, Z to A",
      "size-asc": "Sorted by size, smallest first",
      "size-dsc": "Sorted by size, largest first",
    };
    // A new order added to the tool fails here until the card says what it means.
    expect(Object.keys(captions).sort()).toEqual([...orders].sort());
    for (const order of orders) {
      const card = runCard(cardPage(historyCard));
      await card.initialize();
      await card.open({ history_id: "h1", order }, { history_id: "h1", contents }, { total_items: 2, has_next: false, next_offset: null });
      expect(card.scope()).toBe([captions[order], "Showing 2 of 2"].filter(Boolean).join(" · "));
    }
  });

  it("opens datasets, and names a collection's type without opening it", async () => {
    const card = runCard(cardPage(historyCard));
    await card.initialize();
    await card.open({ history_id: "h1" }, { history_id: "h1", contents }, { total_items: 2, has_next: false, next_offset: null });
    expect(card.scope()).toBe("Showing 2 of 2");
    expect(card.rows()).toEqual(["reads.fastq", "samples"]);
    expect(card.numbers()).toEqual(["1:", "2:"]);
    expect(card.root.all((n) => n.className === "kind").map((n) => n.text)).toEqual(["FASTQ", "SET"]);
    expect(card.root.text).toContain("list, 3 elements");
    const openable = card.root.all((n) => n.tag === "button" && n.className === "row");
    expect(openable).toHaveLength(1);
    await openable[0]!.listeners.click!();
    expect(card.root.text).toContain("fastqsanger");
  });

  it("reads what show_history actually returns", async () => {
    const client = await connect(true);
    const args = { history_id: "h1", limit: 5 };
    const shown = await client.callTool({ name: "show_history", arguments: args });
    const card = runCard(cardPage(historyCard));
    await card.initialize();
    await card.deliver({ method: "ui/notifications/tool-input", params: { arguments: args } });
    await card.deliver({ method: "ui/notifications/tool-result", params: shown });
    expect(card.rows()).toEqual(["reads.fastq", "samples"]);
    expect(card.numbers()).toEqual(["1:", "2:"]);
    expect(card.scope()).toBe("Showing 2 of 2");
    // Titled with the history's name; a result without one leaves the card's own title.
    expect(card.title()).toBe("RNA-seq run");
    await card.open({ history_id: "h1" }, { history_id: "h1", contents }, null);
    expect(card.title()).toBe("Galaxy history");
  });

  it("pages within the same history and filters", async () => {
    const card = runCard(cardPage(historyCard));
    await card.initialize();
    await card.open({ history_id: "h1", deleted: true, visible: false, order: "name-asc", limit: 2 }, { history_id: "h1", contents }, { total_items: 9, has_next: true, next_offset: 2 });
    void card.click("Show more");
    expect(card.sent.at(-1)!.params).toEqual({
      name: "get_history_contents",
      arguments: { history_id: "h1", deleted: true, visible: false, order: "name-asc", limit: 20, offset: 2 },
    });
  });
});

describe("a card over several Galaxies", () => {
  it("names the Galaxy its result came from and keeps paging there", async () => {
    const card = runCard(cardPage(historyCard, { us: "usegalaxy.org", eu: "usegalaxy.eu" }));
    await card.initialize();
    await card.deliver({ method: "ui/notifications/tool-input", params: { arguments: { history_id: "h1" } } });
    const answer = { success: true, data: { history_id: "h1", contents }, pagination: { total_items: 9, has_next: true, next_offset: 2 }, server: "eu" };
    await card.deliver({ method: "ui/notifications/tool-result", params: { content: [{ type: "text", text: JSON.stringify(answer) }] } });
    expect(card.origin()).toBe("usegalaxy.eu");
    void card.click("Show more");
    expect(card.sent.at(-1)!.params).toEqual({ name: "get_history_contents", arguments: { history_id: "h1", server: "eu", limit: 20, offset: 2 } });
  });
});

describe("the histories card", () => {
  it("shows each history's size and keeps a name filter across pages", async () => {
    const card = runCard(cardPage(historiesCard));
    await card.initialize();
    await card.open({ name: "RNA-seq", limit: 1 }, [histories[0]], { total_items: 3, has_next: true, next_offset: 1 });
    expect(card.scope()).toBe("Named “RNA-seq” · Showing 1 of 3");
    expect(card.root.text).toContain("4 items");
    const unnamed = runCard(cardPage(historiesCard));
    await unnamed.initialize();
    await unnamed.open({ name: "" }, [], { total_items: 0, has_next: false, next_offset: null });
    expect(unnamed.scope()).toBe("Named \u201c\u201d · Showing 0 of 0");
    void card.click("Show more");
    expect(card.sent.at(-1)!.params.arguments).toEqual({ name: "RNA-seq", limit: 20, offset: 1 });
  });
});

/** get_run_status's own answer for a case, as both servers give it (contract/envelopes). */
const runAnswer = (name: string) => ({
  content: [{ type: "text", text: readFileSync(new URL(`../../../../contract/envelopes/get_run_status/${name}.json`, import.meta.url), "utf8") }],
});

describe("the run status card", () => {
  async function open(arguments_: Record<string, unknown>, answer: string) {
    const clock = manualClock();
    const card = runCard(cardPage(runStatusCard), clock);
    await card.initialize();
    await card.deliver({ method: "ui/notifications/tool-input", params: { arguments: arguments_ } });
    await card.deliver({ method: "ui/notifications/tool-result", params: runAnswer(answer) });
    return { card, clock };
  }

  it("titles a run with its name and says how far it is, then checks it again with the same handle", async () => {
    const { card, clock } = await open({ job_ids: ["0a0a0a0a0a0a0a0a", "0b0b0b0b0b0b0b0b"] }, "tool_run_by_jobs");
    expect(card.title()).toBe("Concatenate datasets");
    expect(card.scope()).toBe("Running \u00b7 1 of 2 jobs completed \u00b7 Showing 3 of 3");
    expect(card.notice()).toBe("The run is in progress. Check it again later for its latest state.");
    expect(card.rows()).toEqual(["out_file1", "out_file1", "out_file1"]);
    await clock.advance(15_000);
    expect(card.calls()).toEqual([{ name: "get_run_status", arguments: { job_ids: ["0a0a0a0a0a0a0a0a", "0b0b0b0b0b0b0b0b"] } }]);
    const completed = JSON.parse(runAnswer("tool_run_by_jobs").content[0]!.text);
    completed.data.state = "completed";
    completed.data.job_counts = { completed: 2, failed: 0, running: 0, queued: 0, other: 0, total: 2 };
    await card.deliver({ id: card.sent.at(-1)!.id, result: { content: [{ type: "text", text: JSON.stringify(completed) }] } });
    expect(card.scope()).toBe("Completed \u00b7 2 of 2 jobs completed \u00b7 Showing 3 of 3");
    await clock.advance(60_000);
    expect(card.calls()).toHaveLength(1);
  });

  it("keeps checking a run that is failing while other jobs still run", async () => {
    const { card, clock } = await open({ job_ids: ["0a0a0a0a0a0a0a0a", "0b0b0b0b0b0b0b0b"] }, "tool_run_by_jobs");
    const failing = JSON.parse(runAnswer("tool_run_by_jobs").content[0]!.text);
    failing.data.state = "failing";
    await clock.advance(15_000);
    await card.deliver({ id: card.sent.at(-1)!.id, result: { content: [{ type: "text", text: JSON.stringify(failing) }] } });
    expect(card.scope()).toMatch(/^Failing/);
    await clock.advance(15_000);
    expect(card.calls()).toHaveLength(2);
  });

  it("does not check a paused run again", async () => {
    const { card, clock } = await open({ job_ids: ["0a0a0a0a0a0a0a0a", "0b0b0b0b0b0b0b0b"] }, "tool_run_paused");
    expect(card.scope()).toMatch(/^Paused/);
    await clock.advance(60_000);
    expect(card.calls()).toEqual([]);
  });

  it("gives a failed run's reason and does not check it again", async () => {
    const { card, clock } = await open({ invocation_id: "1c1c1c1c1c1c1c1c" }, "workflow_failed");
    expect(card.title()).toBe("RNA-seq QC");
    expect(card.scope()).toBe("Failed \u00b7 1 of 1 job completed \u00b7 Showing 0 of 0");
    expect(card.notice()).toContain("Reason: when not boolean: Type is: str");
    expect(card.root.text).toContain("No outputs listed.");
    expect(card.root.text).not.toContain("yet");
    await clock.advance(60_000);
    expect(card.calls()).toEqual([]);
  });

  it("stops checking a run with more sub-workflows than get_run_status reads", async () => {
    const answer = JSON.parse(runAnswer("workflow_completed").content[0]!.text);
    answer.data.state = "unknown";
    answer.data.reason =
      "This run has more than 20 sub-workflows, more than get_run_status reads; check them with get_invocations before relying on it.";
    const clock = manualClock();
    const card = runCard(cardPage(runStatusCard), clock);
    await card.initialize();
    await card.deliver({ method: "ui/notifications/tool-input", params: { arguments: { invocation_id: "1c1c1c1c1c1c1c1c" } } });
    await card.deliver({ method: "ui/notifications/tool-result", params: { content: [{ type: "text", text: JSON.stringify(answer) }] } });
    await clock.advance(120_000);
    expect(card.calls()).toEqual([]);
  });

  it("keeps checking a run whose sub-workflow jobs went uncounted, at the idle pace", async () => {
    const answer = JSON.parse(runAnswer("workflow_completed").content[0]!.text);
    answer.data.state = "unknown";
    answer.data.reason =
      "Galaxy did not report the jobs of every sub-workflow in this run; check them with get_invocations before relying on it.";
    const result = { content: [{ type: "text", text: JSON.stringify(answer) }] };
    const clock = manualClock();
    const card = runCard(cardPage(runStatusCard), clock);
    await card.initialize();
    await card.deliver({ method: "ui/notifications/tool-input", params: { arguments: { invocation_id: "1c1c1c1c1c1c1c1c" } } });
    await card.deliver({ method: "ui/notifications/tool-result", params: result });
    for (let n = 1; n <= 3; n++) {
      await clock.advance(15_000);
      await card.deliver({ id: card.sent.at(-1)!.id, result });
    }
    expect(card.calls()).toHaveLength(3);
    await clock.advance(59_999);
    expect(card.calls()).toHaveLength(3);
    await clock.advance(1);
    expect(card.calls()).toHaveLength(4);
  });

  it("keeps an open output open when a check lists it elsewhere, beside a dataset with its id", async () => {
    const { card, clock } = await open({ job_ids: ["0a0a0a0a0a0a0a0a", "0b0b0b0b0b0b0b0b"] }, "tool_run_by_jobs");
    await card.root.all((n) => n.tag === "button" && n.className === "row")[1]!.listeners.click!();
    expect(card.root.text).toContain("Typecollection");
    expect(card.root.text).toContain("IDc0000001");
    // A dataset and a collection can share an encoded id.
    const next = JSON.parse(runAnswer("tool_run_by_jobs").content[0]!.text);
    next.data.outputs = [{ name: "new_file", id: "c0000001", src: "hda" }, ...next.data.outputs];
    await clock.advance(15_000);
    await card.deliver({ id: card.sent.at(-1)!.id, result: { content: [{ type: "text", text: JSON.stringify(next) }] } });
    expect(card.root.text).toContain("Typecollection");
    expect(card.root.text).not.toContain("new_file");
  });

  it("says a check failed in an open output's detail, and offers Retry there", async () => {
    const { card, clock } = await open({ invocation_id: "1c1c1c1c1c1c1c1c" }, "workflow_failing");
    await card.root.all((n) => n.tag === "button" && n.className === "row")[0]!.listeners.click!();
    await clock.advance(15_000);
    await card.deliver({ id: card.sent.at(-1)!.id, result: { isError: true, content: [{ type: "text", text: "Galaxy is down" }] } });
    expect(card.button("Back")).toBeDefined();
    expect(card.error()).toBe("Galaxy is down");
    const retrying = card.click("Retry");
    expect(card.calls()).toHaveLength(2);
    await card.deliver({ id: card.sent.at(-1)!.id, result: runAnswer("workflow_failing") });
    await retrying;
    expect(card.error()).toBeUndefined();
    expect(card.button("Back")).toBeDefined();
  });

  it("opens an output to its id", async () => {
    const { card } = await open({ invocation_id: "1c1c1c1c1c1c1c1c" }, "workflow_completed");
    expect(card.rows()).toEqual(["Counts table", "Trimmed reads"]);
    await card.root.all((n) => n.tag === "button" && n.className === "row")[1]!.listeners.click!();
    expect(card.root.text).toContain("Typecollection");
    expect(card.root.text).toContain("IDc0000002");
  });
});
