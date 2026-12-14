import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createGalaxyContext, OUTPUT_BUDGET_BYTES } from "@galaxyproject/galaxy-ops";
import { cardPage, galaxyLabel } from "../src/apps/card-page";
import { DATASETS_CARD_URI, HISTORIES_CARD_URI, HISTORY_CARD_URI, datasetsCard, historiesCard, historyCard } from "../src/apps/cards";
import { buildServer, toolNames } from "../src/server";
import { runCard, toolResult, type FrameFetch } from "./card-host";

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
    if (url.pathname === "/api/histories/h1") return Response.json({ id: "h1", name: "RNA-seq run", user_id: "u1", deleted: false, archived: false });
    if (url.pathname === "/api/users/current") return Response.json({ id: "u1" });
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
    expect(tools.map((t) => t.name).sort()).toEqual([...toolNames(), "show_datasets", "show_histories", "show_history"].sort());
    // The one difference: tools the cards do not call are kept to the model (see the next test).
    const withoutVisibility = tools.filter((t) => !t.name.startsWith("show_")).map(({ _meta, ...rest }) => {
      const { visibility: _v, ...ui } = ((_meta?.ui ?? {}) as Record<string, unknown>);
      return Object.keys(ui).length ? { ...rest, _meta: { ...(_meta as object), ui } } : rest;
    });
    expect(withoutVisibility).toEqual(off);
    for (const [show, read, uri] of [
      ["show_histories", "get_histories", HISTORIES_CARD_URI],
      ["show_history", "get_history_contents", HISTORY_CARD_URI],
    ] as const) {
      const shown = tools.find((t) => t.name === show)!;
      const plain = tools.find((t) => t.name === read)!;
      // show_history is what the history card's Retry repeats, so its frame may call it.
      expect(shown._meta).toEqual({ ui: { resourceUri: uri, ...(show === "show_histories" && { visibility: ["model"] }) } });
      expect(shown.inputSchema).toEqual(plain.inputSchema);
      expect(shown.annotations).toEqual(plain.annotations);
      expect(shown.description).toContain(`use ${read}, which shows nothing`);
      expect(shown.description).toContain(plain.description!);
    }
  });

  it("let a card's frame call only the reads it pages through, keeping every other tool to the model", async () => {
    const { tools } = await (await connect(true)).listTools();
    const visibility = (name: string) => (tools.find((t) => t.name === name)!._meta?.ui as { visibility?: string[] } | undefined)?.visibility;
    const callable = ["get_histories", "get_history_contents", "show_datasets", "show_history"];
    for (const name of callable) expect(visibility(name), name).toBeUndefined();
    // Those four are what the cards' own definitions name, which is where the server reads them from.
    const named = [historiesCard, historyCard, datasetsCard].flatMap((card) => [card.pageTool, card.openTool]).filter(Boolean);
    expect([...new Set(named)].sort()).toEqual(callable);
    for (const tool of tools.filter((t) => !callable.includes(t.name))) {
      expect(visibility(tool.name), tool.name).toEqual(["model"]);
    }
    expect(visibility("run_tool")).toEqual(["model"]);
    expect(tools.find((t) => t.name === "show_history")!._meta).toEqual({ ui: { resourceUri: HISTORY_CARD_URI } });
    // With the cards off nothing is advertised differently.
    expect((await (await connect(false)).listTools()).tools.some((t) => t._meta)).toBe(false);
  });

  it("serve each card as an MCP App", async () => {
    const client = await connect(true);
    for (const card of [historiesCard, historyCard, datasetsCard]) {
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

const TUS_ENDPOINT = "http://galaxy.invalid/api/upload/resumable_upload/";
const TUS_PROBE = `${TUS_ENDPOINT}probe`;
/** What tusd answers a HEAD for an upload it does not have, read from a frame it exposes its headers to. */
const notThere = () => new Response(null, { status: 404, headers: { "Tus-Resumable": "1.0.0" } });

/**
 * The card that takes uploads, its frame's probe answered as by a Galaxy the frame may reach. Its
 * pauses before a resume run at once, and are noted in `pauses`; the host's 30 s wait stays.
 */
const uploadCard = (fetch: FrameFetch, pauses: number[] = []) =>
  runCard(
    cardPage(historyCard, "galaxy.invalid", true),
    (url, init) => (url === TUS_PROBE ? Promise.resolve(notThere()) : fetch(url, init)),
    ((run: () => void, ms: number) => {
      if (ms >= 30000) return setTimeout(run, ms);
      pauses.push(ms);
      queueMicrotask(run);
      return 0;
    }) as unknown as typeof setTimeout,
  );

describe("the history card's Upload file", () => {
  async function connectRemote(apps = true): Promise<Client> {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await buildServer(ctx, { apps, allowLocalFiles: false }).connect(serverSide);
    const client = new Client({ name: "apps-test", version: "0" });
    await client.connect(clientSide);
    return client;
  }
  const meta = async (client: Client, uri: string) => (await client.readResource({ uri })).contents[0]!._meta;

  it("is offered where the server offers the client upload, with the frame let through to Galaxy alone", async () => {
    const client = await connectRemote();
    const { tools } = await client.listTools();
    const tool = (name: string) => tools.find((t) => t.name === name)!;
    // The card can call the two upload tools; upload_file is not listed at all.
    expect(tool("start_file_upload")._meta).toBeUndefined();
    expect(tool("finish_file_upload")._meta).toBeUndefined();
    expect(tool("start_file_upload").description).toContain("If a show_history card shows an Upload file button, the user can instead press it");
    expect(await meta(client, HISTORY_CARD_URI)).toEqual({ ui: { prefersBorder: false, csp: { connectDomains: ["http://galaxy.invalid"] } } });
    expect(await meta(client, HISTORIES_CARD_URI)).toEqual({ ui: { prefersBorder: false } });
    const page = (await client.readResource({ uri: HISTORY_CARD_URI })).contents[0] as { text: string };
    expect(page.text).toBe(cardPage(historyCard, "galaxy.invalid", true));
  });

  it("is not offered where upload_file is, and the upload tools stay off the card", async () => {
    const client = await connect(true);
    expect(await meta(client, HISTORY_CARD_URI)).toEqual({ ui: { prefersBorder: false } });
    const page = (await client.readResource({ uri: HISTORY_CARD_URI })).contents[0] as { text: string };
    expect(page.text).toBe(cardPage(historyCard, "galaxy.invalid"));
    const card = runCard(page.text);
    await card.initialize();
    await card.open({ history_id: "h1" }, { history_id: "h1", upload_endpoint: TUS_ENDPOINT, history_uploadable: true, contents }, null);
    expect(card.button("Upload file")).toBeUndefined();
    // Without the cards the description says nothing of a button.
    const plain = (await (await connectRemote(false)).listTools()).tools.find((t) => t.name === "start_file_upload")!;
    expect(plain.description).not.toContain("Upload file");
  });

  const SESSION = "0f9e8d7c6b5a4321";
  const UPLOAD_URL = `http://galaxy.invalid/api/upload/resumable_upload/${SESSION}`;
  const file = (text: string) => ({ name: "counts.tsv", size: text.length, slice: (from: number, to: number) => text.slice(from, to) });

  // Eight datasets, so the card shows five of them, and the one an upload adds.
  const existing = Array.from({ length: 8 }, (_, i) => ({
    id: `d${i + 1}`, hid: i + 1, name: `item ${i + 1}`, history_content_type: "dataset", extension: "tabular", state: "ok",
  }));
  const uploadedItem = { id: "d9", hid: 9, name: "counts.tsv", history_content_type: "dataset", extension: "tabular", state: "queued" };
  // As get_history_contents lists them: by number, ascending unless told otherwise.
  const ordered = <T>(items: T[], order: unknown) => (order === "hid-dsc" ? [...items].reverse() : items);
  const page = (items: unknown[]) => ({ total_items: items.length, has_next: false, next_offset: null });

  /** The card, opened on history h1, with the upload tools answered as `answer` says. */
  async function uploading(
    fetch: FrameFetch,
    answer: Record<string, unknown> = {},
    opening: Record<string, unknown> = { history_id: "h1" },
    pauses: number[] = [],
  ) {
    const card = uploadCard(fetch, pauses);
    await card.initialize();
    const before = ordered(existing, opening.order);
    await card.open(opening, { history_id: "h1", upload_endpoint: TUS_ENDPOINT, history_uploadable: true, contents: before, history_name: "RNA-seq run" }, page(before));
    const after = ordered([...existing, uploadedItem], opening.order);
    const calls: Record<string, any>[] = [];
    // The host's side: answer each tools/call the frame makes.
    const answerCalls = async () => {
      for (const message of card.sent.filter((m) => m.method === "tools/call" && !calls.includes(m))) {
        calls.push(message);
        const name = message.params.name as string;
        const result =
          answer[name] ??
          (name === "start_file_upload"
            ? toolResult({ upload_url: UPLOAD_URL, session_id: SESSION, chunk_bytes: 4 })
            : name === "finish_file_upload"
              ? toolResult({ outputs: [{ id: "d9", hid: 9 }], jobs: [] })
              : toolResult({ history_id: "h1", contents: after }, page(after)));
        await card.deliver({ id: message.id, result });
      }
    };
    return { card, calls, answerCalls };
  }

  async function pick(card: ReturnType<typeof runCard>, picked: unknown, answerCalls: () => Promise<void>) {
    await card.click("Upload file");
    const picker = card.root.all((n) => n.tag === "input")[0]!;
    picker.files = [picked];
    const done = picker.listeners.change!();
    // Each tool call waits on the host; answer them as they come until the upload settles.
    for (let i = 0; i < 6; i++) await answerCalls();
    await done;
  }

  it("sends the file from the frame to Galaxy in chunk_bytes pieces, then adds it and shows it newest first", async () => {
    const patches: { offset: string; body: unknown }[] = [];
    const { card, calls, answerCalls } = await uploading(async (url, init) => {
      expect(url).toBe(UPLOAD_URL);
      expect(init.method).toBe("PATCH");
      expect(init).toMatchObject({
        credentials: "omit",
        redirect: "error",
        headers: { "Tus-Resumable": "1.0.0", "Content-Type": "application/offset+octet-stream" },
      });
      patches.push({ offset: init.headers["Upload-Offset"]!, body: init.body });
      const next = Number(init.headers["Upload-Offset"]) + String(init.body).length;
      return new Response(null, { status: 204, headers: { "Upload-Offset": String(next) } });
    }, {}, { history_id: "h1", order: "hid-dsc" });
    await pick(card, file("a\tb\n1\t2\n"), answerCalls);
    expect(patches).toEqual([
      { offset: "0", body: "a\tb\n" },
      { offset: "4", body: "1\t2\n" },
    ]);
    expect(calls.map((m) => [m.params.name, m.params.arguments])).toEqual([
      ["start_file_upload", { file_name: "counts.tsv", size: 8 }],
      ["finish_file_upload", { history_id: "h1", session_id: SESSION, file_name: "counts.tsv" }],
      ["get_history_contents", { history_id: "h1", order: "hid-dsc", limit: 20, offset: 0 }],
    ]);
    expect(card.root.text).toContain("Added counts.tsv as dataset 9.");
    expect(card.rows()[0]).toBe("counts.tsv");
    expect(card.title()).toBe("RNA-seq run");
  });

  it("names the new dataset's number in the default order, where it lands past the rows shown", async () => {
    const { card, answerCalls } = await uploading(async (_url, init) => {
      const next = Number(init.headers["Upload-Offset"]) + String(init.body).length;
      return new Response(null, { status: 204, headers: { "Upload-Offset": String(next) } });
    });
    await pick(card, file("a\tb\n"), answerCalls);
    expect(card.root.text).toContain("Added counts.tsv as dataset 9.");
    expect(card.rows()).toEqual(["item 1", "item 2", "item 3", "item 4", "item 5"]);
    expect(card.scope()).toBe("Showing 5 of 9");
  });

  it("picks up from what Galaxy holds after a dropped connection", async () => {
    const sent: string[] = [];
    let dropped = false;
    const { card, answerCalls } = await uploading(async (_url, init) => {
      if (init.method === "HEAD") return new Response(null, { status: 200, headers: { "Upload-Offset": "4" } });
      if (init.headers["Upload-Offset"] === "4" && !dropped) {
        dropped = true;
        throw new TypeError("network");
      }
      sent.push(init.headers["Upload-Offset"]!);
      return new Response(null, { status: 204, headers: { "Upload-Offset": String(Number(init.headers["Upload-Offset"]) + 4) } });
    });
    await pick(card, file("a\tb\n1\t2\n"), answerCalls);
    expect(sent).toEqual(["0", "4"]);
    expect(card.root.text).toContain("Added counts.tsv as dataset 9.");
  });

  it("picks up a first chunk whose answer was lost, rather than call the frame blocked", async () => {
    const sent: string[] = [];
    let lost = false;
    const { card, answerCalls } = await uploading(async (_url, init) => {
      if (init.method === "HEAD") return new Response(null, { status: 200, headers: { "Upload-Offset": "4" } });
      sent.push(init.headers["Upload-Offset"]!);
      if (!lost) {
        lost = true;
        throw new TypeError("network");
      }
      return new Response(null, { status: 204, headers: { "Upload-Offset": "8" } });
    });
    await pick(card, file("a\tb\n1\t2\n"), answerCalls);
    expect(sent).toEqual(["0", "4"]);
    expect(card.root.text).toContain("Added counts.tsv as dataset 9.");
  });

  it("says the connection kept dropping when no request after the probe reaches Galaxy, and adds nothing", async () => {
    const { card, calls, answerCalls } = await uploading(() => Promise.reject(new TypeError("Failed to fetch")));
    await pick(card, file("a\tb\n"), answerCalls);
    expect(card.root.text).toContain("The connection to Galaxy kept dropping, so the upload stopped. Try again.");
    expect(calls.map((m) => m.params.name)).toEqual(["start_file_upload"]);
    expect(card.button("Upload file")!.disabled).toBe(false);
  });

  it("keeps retrying when the first PATCH and the HEAD after it both fail, since the probe reached Galaxy", async () => {
    const pauses: number[] = [];
    const answers: (Response | TypeError)[] = [
      new TypeError("Failed to fetch"), // PATCH 0
      new TypeError("Failed to fetch"), // HEAD
      new Response(null, { status: 204, headers: { "Upload-Offset": "4" } }), // PATCH 0 again
      new Response(null, { status: 204, headers: { "Upload-Offset": "8" } }), // PATCH 4
    ];
    const { card, answerCalls } = await uploading(async () => {
      const next = answers.shift()!;
      if (next instanceof TypeError) throw next;
      return next;
    }, {}, { history_id: "h1" }, pauses);
    await pick(card, file("a\tb\n1\t2\n"), answerCalls);
    expect(pauses).toEqual([1000]);
    expect(card.root.text).toContain("Added counts.tsv as dataset 9.");
  });

  it("waits 1, 2 and 4 s before each resume, then says in its own words that the connection kept dropping", async () => {
    const pauses: number[] = [];
    const { card, calls, answerCalls } = await uploading(async (_url, init) => {
      if (init.method === "HEAD") return new Response(null, { status: 200, headers: { "Upload-Offset": "4" } });
      if (init.headers["Upload-Offset"] === "0") return new Response(null, { status: 204, headers: { "Upload-Offset": "4" } });
      throw new TypeError("Failed to fetch");
    }, {}, { history_id: "h1" }, pauses);
    await pick(card, file("a\tb\n1\t2\n"), answerCalls);
    expect(pauses).toEqual([1000, 2000, 4000]);
    expect(card.root.text).toContain("The connection to Galaxy kept dropping, so the upload stopped. Try again.");
    expect(card.root.text).not.toContain("Failed to fetch");
    expect(calls.map((m) => m.params.name)).toEqual(["start_file_upload"]);
  });

  it("resumes after tusd's 423 while a dropped request still holds the upload, on a PATCH or a HEAD", async () => {
    const pauses: number[] = [];
    const answers = [
      new Response(null, { status: 204, headers: { "Upload-Offset": "4" } }), // PATCH 0
      new Response(null, { status: 423 }), // PATCH 4: locked
      new Response(null, { status: 423 }), // HEAD: still locked
      new Response(null, { status: 423 }), // PATCH 4 again: still locked
      new Response(null, { status: 200, headers: { "Upload-Offset": "4" } }), // HEAD
      new Response(null, { status: 204, headers: { "Upload-Offset": "8" } }), // PATCH 4
    ];
    const asked: string[] = [];
    const { card, answerCalls } = await uploading(async (_url, init) => {
      asked.push(init.method === "HEAD" ? "HEAD" : `PATCH ${init.headers["Upload-Offset"]}`);
      return answers.shift()!;
    }, {}, { history_id: "h1" }, pauses);
    await pick(card, file("a\tb\n1\t2\n"), answerCalls);
    expect(asked).toEqual(["PATCH 0", "PATCH 4", "HEAD", "PATCH 4", "HEAD", "PATCH 4"]);
    expect(pauses).toEqual([1000, 2000]);
    expect(card.root.text).toContain("Added counts.tsv as dataset 9.");
  });

  it("says an empty file is empty, and asks nothing", async () => {
    const { card, calls, answerCalls } = await uploading(() => Promise.reject(new Error("not reached")));
    await pick(card, file(""), answerCalls);
    expect(card.root.text).toContain("The file is empty.");
    expect(calls).toEqual([]);
  });

  it("sends nothing to an upload address outside the route it probed", async () => {
    let sent = 0;
    const elsewhere = toolResult({ upload_url: `http://elsewhere.invalid/api/upload/resumable_upload/${SESSION}`, session_id: SESSION, chunk_bytes: 4 });
    const { card, calls, answerCalls } = await uploading(async () => {
      sent++;
      return new Response(null, { status: 204 });
    }, { start_file_upload: elsewhere });
    await pick(card, file("a\tb\n"), answerCalls);
    expect(card.root.text).toContain("Galaxy named an upload address outside its upload route, so nothing was sent.");
    expect(sent).toBe(0);
    expect(calls.map((m) => m.params.name)).toEqual(["start_file_upload"]);
  });

  it("gives up when Galaxy keeps rolling back what it took, rather than loop", async () => {
    const pauses: number[] = [];
    const { card, calls, answerCalls } = await uploading(async (_url, init) => {
      if (init.method === "HEAD") return new Response(null, { status: 200, headers: { "Upload-Offset": "0" } });
      if (init.headers["Upload-Offset"] === "0") return new Response(null, { status: 204, headers: { "Upload-Offset": "4" } });
      return new Response(null, { status: 423 });
    }, {}, { history_id: "h1" }, pauses);
    await pick(card, file("a\tb\n1\t2\n"), answerCalls);
    expect(pauses).toEqual([1000, 2000, 4000]);
    expect(card.root.text).toContain("Galaxy refused the file (HTTP 423).");
    expect(calls.map((m) => m.params.name)).toEqual(["start_file_upload"]);
  });

  it("tries again when the resume's HEAD itself fails, rather than give up at once", async () => {
    const pauses: number[] = [];
    const answers = [
      new Response(null, { status: 204, headers: { "Upload-Offset": "4" } }), // PATCH 0
      new Response(null, { status: 423 }), // PATCH 4: locked
      new Response(null, { status: 503 }), // HEAD: Galaxy busy
      new Response(null, { status: 204, headers: { "Upload-Offset": "8" } }), // PATCH 4
    ];
    const { card, answerCalls } = await uploading(async () => answers.shift()!, {}, { history_id: "h1" }, pauses);
    await pick(card, file("a\tb\n1\t2\n"), answerCalls);
    expect(pauses).toEqual([1000]);
    expect(card.root.text).toContain("Added counts.tsv as dataset 9.");
  });

  it("starts its retries over when a resume's HEAD shows Galaxy took more, so lost answers do not end the upload", async () => {
    const pauses: number[] = [];
    let held = 0;
    // Galaxy takes every chunk, but each PATCH's answer is lost on the way back.
    const { card, answerCalls } = await uploading(async (_url, init) => {
      if (init.method === "HEAD") return new Response(null, { status: 200, headers: { "Upload-Offset": String(held) } });
      held = Number(init.headers["Upload-Offset"]) + 4;
      throw new TypeError("Failed to fetch");
    }, {}, { history_id: "h1" }, pauses);
    await pick(card, file("a\tb\n1\t2\n3\t4\n5\t6\n"), answerCalls);
    expect(pauses).toEqual([1000, 1000, 1000, 1000]);
    expect(card.root.text).toContain("Added counts.tsv as dataset 9.");
  });

  it("finishes into the history it started on when the host moves the card mid-upload, and leaves the new list alone", async () => {
    let moved = false;
    let card: ReturnType<typeof runCard> | undefined;
    const started = await uploading(async (_url, init) => {
      if (!moved) {
        moved = true;
        await card!.deliver({ method: "ui/notifications/tool-input", params: { arguments: { history_id: "h2" } } });
      }
      const next = Number(init.headers["Upload-Offset"]) + String(init.body).length;
      return new Response(null, { status: 204, headers: { "Upload-Offset": String(next) } });
    });
    card = started.card;
    await pick(card, file("a\tb\n"), started.answerCalls);
    // The move inside the PATCH costs the upload a few turns; answer on until it settles.
    for (let i = 0; i < 6; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await started.answerCalls();
    }
    const finish = started.calls.find((m) => m.params.name === "finish_file_upload")!;
    expect(finish.params.arguments.history_id).toBe("h1");
    expect(started.calls.map((m) => m.params.name)).toEqual(["start_file_upload", "finish_file_upload"]);
    // The card is no longer on that history, so the note names it.
    expect(card.root.text).toContain("Added counts.tsv to RNA-seq run as dataset 9.");
  });

  it.each([
    ["another Galaxy", { server: "eu" }],
    ["the same Galaxy", {}],
  ])("refreshes nothing when a result for another history on %s arrives mid-upload, ahead of its input", async (_where, server) => {
    let moved = false;
    let card: ReturnType<typeof runCard> | undefined;
    const started = await uploading(async (_url, init) => {
      if (!moved) {
        moved = true;
        const answer = { success: true, data: { history_id: "h2", contents: [], history_name: "Elsewhere" }, pagination: page([]), ...server };
        await card!.deliver({ method: "ui/notifications/tool-result", params: { content: [{ type: "text", text: JSON.stringify(answer) }] } });
      }
      const next = Number(init.headers["Upload-Offset"]) + String(init.body).length;
      return new Response(null, { status: 204, headers: { "Upload-Offset": String(next) } });
    });
    card = started.card;
    await pick(card, file("a\tb\n"), started.answerCalls);
    for (let i = 0; i < 6; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await started.answerCalls();
    }
    expect(started.calls.map((m) => m.params.name)).toEqual(["start_file_upload", "finish_file_upload"]);
    expect(card.rows()).toEqual([]);
    expect(card.root.text).toContain("Added counts.tsv to RNA-seq run as dataset 9.");
  });

  it("sends nothing when the host named another Galaxy while the picker was open", async () => {
    const { card, calls, answerCalls } = await uploading(() => Promise.reject(new Error("not reached")));
    await card.click("Upload file");
    await card.deliver({ method: "ui/notifications/tool-input", params: { arguments: { history_id: "h1", server: "eu" } } });
    const picker = card.root.all((n) => n.tag === "input")[0]!;
    picker.files = [file("a\tb\n")];
    await picker.listeners.change!();
    await answerCalls();
    expect(card.root.text).toContain("The card moved to another history while the file was picked, so nothing was sent.");
    expect(calls).toEqual([]);
  });

  /** A show_history result for h1 that names the Galaxy that answered. */
  const answeredBy = (server: string) => {
    const answer = { success: true, data: { history_id: "h1", upload_endpoint: TUS_ENDPOINT, history_uploadable: true, contents: existing }, pagination: page(existing), server };
    return { method: "ui/notifications/tool-result", params: { content: [{ type: "text", text: JSON.stringify(answer) }] } };
  };

  it("sends nothing when the host named another Galaxy and an older result from the first one came in after", async () => {
    const { card, calls, answerCalls } = await uploading(() => Promise.reject(new Error("not reached")));
    await card.deliver({ method: "ui/notifications/tool-input", params: { arguments: { history_id: "h1", server: "us" } } });
    await card.deliver(answeredBy("us"));
    await card.click("Upload file");
    await card.deliver({ method: "ui/notifications/tool-input", params: { arguments: { history_id: "h1", server: "eu" } } });
    await card.deliver(answeredBy("us"));
    const picker = card.root.all((n) => n.tag === "input")[0]!;
    picker.files = [file("a\tb\n")];
    await picker.listeners.change!();
    await answerCalls();
    expect(card.root.text).toContain("The card moved to another history while the file was picked, so nothing was sent.");
    expect(calls).toEqual([]);
  });

  it("offers no upload when the first result after a new input is a late one for another history or Galaxy", async () => {
    const { card } = await uploading(() => Promise.reject(new Error("not reached")));
    expect(card.button("Upload file")).toBeDefined();
    const input = (args: Record<string, unknown>) => card.deliver({ method: "ui/notifications/tool-input", params: { arguments: args } });
    // The host moved on to h2; h1's result comes in late.
    await input({ history_id: "h2" });
    await card.deliver(answeredBy("us"));
    expect(card.button("Upload file")).toBeUndefined();
    // The host named eu for h1; us's result comes in late.
    await input({ history_id: "h1", server: "eu" });
    await card.deliver(answeredBy("us"));
    expect(card.button("Upload file")).toBeUndefined();
    // An input answered by its own result offers it again.
    await input({ history_id: "h1", server: "eu" });
    await card.deliver(answeredBy("eu"));
    expect(card.button("Upload file")).toBeDefined();
  });

  it("offers no upload while the host names another Galaxy than the one whose result is shown", async () => {
    const { card, calls, answerCalls } = await uploading(async (_url, init) => {
      const next = Number(init.headers["Upload-Offset"]) + String(init.body).length;
      return new Response(null, { status: 204, headers: { "Upload-Offset": String(next) } });
    });
    await card.deliver(answeredBy("us"));
    await card.deliver({ method: "ui/notifications/tool-input", params: { arguments: { history_id: "h1", server: "eu" } } });
    expect(card.button("Upload file")).toBeUndefined();
    // Once eu's own result is in, the upload goes there.
    await card.deliver(answeredBy("eu"));
    await pick(card, file("a\tb\n"), answerCalls);
    const tools = calls.filter((c) => c.params.name !== "get_history_contents");
    expect(tools.map((c) => [c.params.name, c.params.arguments.server])).toEqual([
      ["start_file_upload", "eu"],
      ["finish_file_upload", "eu"],
    ]);
  });

  it("sends nothing when the host repeats its input while the picker is open, until that input's result comes", async () => {
    const { card, calls, answerCalls } = await uploading(async (_url, init) => {
      const next = Number(init.headers["Upload-Offset"]) + String(init.body).length;
      return new Response(null, { status: 204, headers: { "Upload-Offset": String(next) } });
    });
    await card.click("Upload file");
    await card.deliver({ method: "ui/notifications/tool-input", params: { arguments: { history_id: "h1" } } });
    const picker = card.root.all((n) => n.tag === "input")[0]!;
    picker.files = [file("a\tb\n")];
    await picker.listeners.change!();
    await answerCalls();
    expect(calls).toEqual([]);
    expect(card.root.text).toContain("The card was given a new call while the file was picked, so nothing was sent.");
    // Its result answers it, and the upload is offered again.
    await card.deliver(answeredBy("us"));
    await pick(card, file("a\tb\n"), answerCalls);
    expect(calls.map((m) => [m.params.name, m.params.arguments.server])).toEqual([
      ["start_file_upload", "us"],
      ["finish_file_upload", "us"],
      ["get_history_contents", "us"],
    ]);
  });

  it("drops the note about an upload once the card shows another history", async () => {
    const { card, answerCalls } = await uploading(async (_url, init) => {
      const next = Number(init.headers["Upload-Offset"]) + String(init.body).length;
      return new Response(null, { status: 204, headers: { "Upload-Offset": String(next) } });
    });
    await pick(card, file("a\tb\n"), answerCalls);
    expect(card.root.text).toContain("Added counts.tsv as dataset 9.");
    await card.open({ history_id: "h2" }, { history_id: "h2", upload_endpoint: TUS_ENDPOINT, history_uploadable: true, contents: [] }, page([]));
    expect(card.root.text).not.toContain("Added counts.tsv");
  });

  it("says nothing of a refresh the host refused after a newer result for the same history", async () => {
    const { card, calls, answerCalls } = await uploading(async (_url, init) => {
      const next = Number(init.headers["Upload-Offset"]) + String(init.body).length;
      return new Response(null, { status: 204, headers: { "Upload-Offset": String(next) } });
    }, { get_history_contents: null });
    await card.click("Upload file");
    const picker = card.root.all((n) => n.tag === "input")[0]!;
    picker.files = [file("a\tb\n")];
    const done = picker.listeners.change!();
    for (let i = 0; i < 4; i++) {
      for (const message of card.sent.filter((m) => m.method === "tools/call" && !calls.includes(m))) {
        if (message.params.name === "get_history_contents") {
          calls.push(message);
          await card.open({ history_id: "h1" }, { history_id: "h1", upload_endpoint: TUS_ENDPOINT, history_uploadable: true, contents: existing }, page(existing));
          await card.deliver({ id: message.id, error: { code: -32000, message: "The host gave up." } });
        }
      }
      await answerCalls();
    }
    await done;
    expect(card.root.text).toContain("Added counts.tsv as dataset 9.");
    expect(card.root.text).not.toContain("could not be refreshed");
  });

  it("sends nothing when the host moved the card to another history that takes uploads while the picker was open", async () => {
    const { card, calls, answerCalls } = await uploading(() => Promise.reject(new Error("not reached")));
    await card.click("Upload file");
    await card.open({ history_id: "h2" }, { history_id: "h2", upload_endpoint: TUS_ENDPOINT, history_uploadable: true, contents: [] }, page([]));
    expect(card.button("Upload file")).toBeDefined();
    const picker = card.root.all((n) => n.tag === "input")[0]!;
    picker.files = [file("a\tb\n")];
    await picker.listeners.change!();
    await answerCalls();
    expect(card.root.text).toContain("The card moved to another history while the file was picked, so nothing was sent.");
    expect(calls).toEqual([]);
  });

  it("sends nothing when the host moved the card to a history that takes no uploads while the picker was open", async () => {
    const { card, calls, answerCalls } = await uploading(() => Promise.reject(new Error("not reached")));
    await card.click("Upload file");
    await card.deliver({ method: "ui/notifications/tool-input", params: { arguments: { history_id: "h2" } } });
    expect(card.button("Upload file")).toBeUndefined();
    const picker = card.root.all((n) => n.tag === "input")[0]!;
    picker.files = [file("a\tb\n")];
    await picker.listeners.change!();
    await answerCalls();
    expect(card.root.text).toContain("The card moved to another history while the file was picked, so nothing was sent.");
    expect(calls).toEqual([]);
  });

  it("does not bring back a list that a failed result replaced while it was refreshed", async () => {
    let card: ReturnType<typeof runCard> | undefined;
    const started = await uploading(async (_url, init) => {
      const next = Number(init.headers["Upload-Offset"]) + String(init.body).length;
      return new Response(null, { status: 204, headers: { "Upload-Offset": String(next) } });
    }, {
      get_history_contents: undefined,
    });
    card = started.card;
    await card.click("Upload file");
    const picker = card.root.all((n) => n.tag === "input")[0]!;
    picker.files = [file("a\tb\n")];
    const done = picker.listeners.change!();
    // Answer start and finish; then, before the refresh is answered, the host hands a failure.
    for (let i = 0; i < 4; i++) {
      for (const message of card.sent.filter((m) => m.method === "tools/call" && !started.calls.includes(m))) {
        const name = message.params.name as string;
        if (name === "get_history_contents") {
          await card.deliver({ method: "ui/notifications/tool-result", params: { isError: true, content: [{ type: "text", text: "Galaxy is down" }] } });
        }
        await started.answerCalls();
      }
    }
    await done;
    expect(card.scope()).toBe("Could not load");
    expect(card.rows()).toEqual([]);
  });

  it.each([
    ["rows", undefined],
    ["failure", { isError: true, content: [{ type: "text", text: "Galaxy is busy." }] }],
  ])("does not put a late refresh's %s under the history the card moved to", async (_what, refreshed) => {
    let card: ReturnType<typeof runCard> | undefined;
    const started = await uploading(async (_url, init) => {
      const next = Number(init.headers["Upload-Offset"]) + String(init.body).length;
      return new Response(null, { status: 204, headers: { "Upload-Offset": String(next) } });
    }, {
      get_history_contents: refreshed,
    });
    card = started.card;
    await card.click("Upload file");
    const picker = card.root.all((n) => n.tag === "input")[0]!;
    picker.files = [file("a\tb\n")];
    const done = picker.listeners.change!();
    const other = [{ id: "e1", hid: 1, name: "other data", history_content_type: "dataset", extension: "txt", state: "ok" }];
    // Answer start and finish; with the refresh asked for, the card moves to h2, then the refresh is answered.
    for (let i = 0; i < 4; i++) {
      for (const message of card.sent.filter((m) => m.method === "tools/call" && !started.calls.includes(m))) {
        if (message.params.name === "get_history_contents") {
          await card.open({ history_id: "h2" }, { history_id: "h2", upload_endpoint: TUS_ENDPOINT, history_uploadable: true, contents: other }, page(other));
        }
        await started.answerCalls();
      }
    }
    await done;
    expect(card.rows()).toEqual(["other data"]);
    // Worded after the move: it names the history the file went into, and nothing of the refresh.
    expect(card.root.text).toContain("Added counts.tsv to RNA-seq run as dataset 9.");
    expect(card.root.text).not.toContain("could not be refreshed");
  });

  it("passes on Galaxy's refusal without the tool-call wrapping", async () => {
    const refused = { isError: true, content: [{ type: "text", text: "Error calling tool 'start_file_upload': Galaxy refused an upload of 4 bytes." }] };
    const { card, answerCalls } = await uploading(() => Promise.reject(new Error("not reached")), { start_file_upload: refused });
    await pick(card, file("a\tb\n"), answerCalls);
    expect(card.root.text).toContain("Galaxy refused an upload of 4 bytes.");
    expect(card.root.text).not.toContain("Error calling tool");
  });
});

describe("the history card's upload, when Galaxy's offsets do not add up", () => {
  const SESSION = "0f9e8d7c6b5a4321";
  const UPLOAD_URL = `http://galaxy.invalid/api/upload/resumable_upload/${SESSION}`;
  const file = (text: string) => ({ name: "counts.tsv", size: text.length, slice: (from: number, to: number) => text.slice(from, to) });

  async function upload(fetch: FrameFetch) {
    const card = uploadCard(fetch);
    await card.initialize();
    await card.open({ history_id: "h1" }, { history_id: "h1", upload_endpoint: TUS_ENDPOINT, history_uploadable: true, contents }, null);
    await card.click("Upload file");
    const picker = card.root.all((n) => n.tag === "input")[0]!;
    picker.files = [file("a\tb\n1\t2\n")];
    const done = picker.listeners.change!();
    const answered = new Set<unknown>();
    for (let i = 0; i < 20; i++) {
      for (const message of card.sent.filter((m) => m.method === "tools/call" && !answered.has(m))) {
        answered.add(message);
        const result = message.params.name === "start_file_upload" ? toolResult({ upload_url: UPLOAD_URL, session_id: SESSION, chunk_bytes: 4 }) : toolResult({ outputs: [], jobs: [] });
        await card.deliver({ id: message.id, result });
      }
    }
    await done;
    return { card, finished: card.sent.some((m) => m.params?.name === "finish_file_upload") };
  }

  it("stops when Galaxy says it holds more than was sent, rather than skip a chunk", async () => {
    const { card, finished } = await upload(async () => new Response(null, { status: 204, headers: { "Upload-Offset": "16" } }));
    expect(card.root.text).toContain("Galaxy did not take the file.");
    expect(finished).toBe(false);
  });

  it("stops when Galaxy takes nothing, rather than try the same chunk forever", async () => {
    let patches = 0;
    const { card, finished } = await upload(async (_url, init) => {
      if (init.method === "HEAD") return new Response(null, { status: 200, headers: { "Upload-Offset": "0" } });
      patches++;
      return patches === 1 ? new Response(null, { status: 204, headers: { "Upload-Offset": "0" } }) : new Response(null, { status: 409 });
    });
    expect(card.root.text).toContain("Galaxy did not take the file.");
    expect(patches).toBe(1);
    expect(finished).toBe(false);
  });

  it("says an upload Galaxy no longer has expired, rather than that the connection dropped", async () => {
    const { card, finished } = await upload(async (_url, init) =>
      init.method === "HEAD" ? new Response(null, { status: 410 }) : Promise.reject(new TypeError("Failed to fetch")),
    );
    expect(card.root.text).toContain("Galaxy no longer has this upload; it may have expired. Upload the file again.");
    expect(finished).toBe(false);
  });

  it.each([404, 410])("says an upload expired when a PATCH gets %i, as when a HEAD does", async (status) => {
    const { card, finished } = await upload(async () => new Response(null, { status }));
    expect(card.root.text).toContain("Galaxy no longer has this upload; it may have expired. Upload the file again.");
    expect(finished).toBe(false);
  });

  it("does not resume from what a failed HEAD says", async () => {
    const offsets: string[] = [];
    const { card, finished } = await upload(async (_url, init) => {
      if (init.method === "HEAD") return new Response(null, { status: 403, headers: { "Upload-Offset": "4" } });
      offsets.push(init.headers["Upload-Offset"]!);
      return new Response(null, { status: 409 });
    });
    expect(offsets).toEqual(["0"]);
    expect(card.root.text).toContain("Galaxy refused the file (HTTP 409).");
    expect(finished).toBe(false);
  });
});

describe("the history card while it uploads", () => {
  const SESSION = "0f9e8d7c6b5a4321";
  const UPLOAD_URL = `http://galaxy.invalid/api/upload/resumable_upload/${SESSION}`;

  async function opened(fetch: FrameFetch) {
    const card = uploadCard(fetch);
    await card.initialize();
    const many = Array.from({ length: 8 }, (_, i) => ({ ...contents[0]!, id: `d${i}`, hid: i + 1, name: `item ${i + 1}` }));
    await card.open({ history_id: "h1" }, { history_id: "h1", upload_endpoint: TUS_ENDPOINT, history_uploadable: true, contents: many }, { total_items: 30, has_next: true, next_offset: 8 });
    await card.click("Upload file");
    const picker = card.root.all((n) => n.tag === "input")[0]!;
    picker.files = [{ name: "counts.tsv", size: 4, slice: () => "a\tb\n" }];
    const done = picker.listeners.change!();
    return { card, done };
  }

  it("keeps Show more and Upload file off until the upload is done", async () => {
    const { card, done } = await opened(async () => new Response(null, { status: 204, headers: { "Upload-Offset": "4" } }));
    expect(card.button("Show more")!.disabled).toBe(true);
    expect(card.button("Upload file")!.disabled).toBe(true);
    const start = card.sent.find((m) => m.params?.name === "start_file_upload")!;
    await card.deliver({ id: start.id, result: toolResult({ upload_url: UPLOAD_URL, session_id: SESSION, chunk_bytes: 4 }) });
    const finish = card.sent.find((m) => m.params?.name === "finish_file_upload")!;
    await card.deliver({ id: finish.id, result: toolResult({ outputs: [], jobs: [] }) });
    const page = card.sent.find((m) => m.params?.name === "get_history_contents")!;
    await card.deliver({ id: page.id, result: { isError: true, content: [{ type: "text", text: "Galaxy is busy." }] } });
    await done;
    expect(card.button("Show more")!.disabled).toBe(false);
    // The file is in; the list says it could not catch up, and the paging stays as it was.
    expect(card.root.text).toContain("Added counts.tsv to this history. The list could not be refreshed: Galaxy is busy.");
    expect(card.button("Retry")).toBeUndefined();
  });
});

describe("the history card's probe of Galaxy's upload route", () => {
  /** The card opened on h1, its frame's every request answered by `fetch`. */
  async function probed(fetch: FrameFetch, data: Record<string, unknown> = { upload_endpoint: TUS_ENDPOINT, history_uploadable: true }) {
    const card = runCard(cardPage(historyCard, "galaxy.invalid", true), fetch);
    await card.initialize();
    await card.open({ history_id: "h1" }, { history_id: "h1", contents, ...data }, null);
    return card;
  }

  it("asks once, with tus's header and no credentials, and offers Upload file when Galaxy answers", async () => {
    const asked: { url: string; init: Record<string, unknown> }[] = [];
    const card = await probed(async (url, init) => {
      asked.push({ url, init });
      return notThere();
    });
    expect(asked).toEqual([
      { url: TUS_PROBE, init: { method: "HEAD", headers: { "Tus-Resumable": "1.0.0" }, credentials: "omit", redirect: "error" } },
    ]);
    expect(card.button("Upload file")).toBeDefined();
    await card.click("Collapse");
    await card.click("Expand");
    expect(asked).toHaveLength(1);
  });

  it("leaves the button out when the host keeps the frame from Galaxy", async () => {
    const card = await probed(() => Promise.reject(new TypeError("Failed to fetch")));
    expect(card.button("Upload file")).toBeUndefined();
  });

  it("leaves the button out when Galaxy answers but keeps the tus headers from the frame", async () => {
    // Galaxy's own CORS handling answers without exposing them, so a PATCH's offset could not be read.
    const card = await probed(async () => new Response(null, { status: 404 }));
    expect(card.button("Upload file")).toBeUndefined();
  });

  it("asks OPTIONS next, for tuspyserver behind a proxy that exposes the tus headers, whose 404 names no version", async () => {
    const asked: string[] = [];
    const card = await probed(async (url, init) => {
      asked.push(`${init.method} ${url}`);
      return init.method === "HEAD"
        ? new Response(null, { status: 404 })
        : new Response(null, { status: 204, headers: { "Tus-Resumable": "1.0.0", "Tus-Version": "1.0.0" } });
    });
    expect(asked).toEqual([`HEAD ${TUS_PROBE}`, `OPTIONS ${TUS_ENDPOINT}`]);
    expect(card.button("Upload file")).toBeDefined();
  });

  it("asks OPTIONS when the HEAD's answer is kept from the frame, as nginx's add_header does on a 404", async () => {
    const asked: string[] = [];
    const card = await probed(async (url, init) => {
      asked.push(`${init.method} ${url}`);
      if (init.method === "HEAD") throw new TypeError("Failed to fetch");
      return new Response(null, { status: 204, headers: { "Tus-Resumable": "1.0.0", "Tus-Version": "1.0.0" } });
    });
    expect(asked).toEqual([`HEAD ${TUS_PROBE}`, `OPTIONS ${TUS_ENDPOINT}`]);
    expect(card.button("Upload file")).toBeDefined();
  });

  it("leaves the button out when the route answers with an error of its own", async () => {
    // tusd names its version on every answer, a failing store's 500 too.
    const card = await probed(async () => new Response(null, { status: 500, headers: { "Tus-Resumable": "1.0.0" } }));
    expect(card.button("Upload file")).toBeUndefined();
  });

  it("leaves the button out when the route speaks a tus other than 1.0.0", async () => {
    const card = await probed(async () => new Response(null, { status: 412, headers: { "Tus-Resumable": "0.2.2" } }));
    expect(card.button("Upload file")).toBeUndefined();
  });

  it("probes after Retry, which repeats show_history, when the opening call failed", async () => {
    let asked = 0;
    const card = runCard(cardPage(historyCard, "galaxy.invalid", true), async () => {
      asked++;
      return notThere();
    });
    await card.initialize();
    await card.deliver({ method: "ui/notifications/tool-input", params: { arguments: { history_id: "h1" } } });
    await card.deliver({ method: "ui/notifications/tool-result", params: { isError: true, content: [{ type: "text", text: "Galaxy is busy" }] } });
    const retrying = card.click("Retry");
    const call = card.sent.at(-1)!;
    expect(call.params).toEqual({ name: "show_history", arguments: { history_id: "h1" } });
    await card.deliver({
      id: call.id,
      result: toolResult({ history_id: "h1", contents, upload_endpoint: TUS_ENDPOINT, history_uploadable: true, history_name: "RNA-seq run" }),
    });
    await retrying;
    expect(asked).toBe(1);
    expect(card.button("Upload file")).toBeDefined();
  });

  it("leaves the button out, and asks nothing, when the result names no upload route", async () => {
    let asked = 0;
    const card = await probed(async () => {
      asked++;
      return notThere();
    }, {});
    expect(asked).toBe(0);
    expect(card.button("Upload file")).toBeUndefined();
  });

  it("is told where the route is by show_history, only on a server that offers the client upload", async () => {
    const shown = async (allowLocalFiles: boolean) => {
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await buildServer(ctx, { apps: true, allowLocalFiles }).connect(serverSide);
      const client = new Client({ name: "apps-test", version: "0" });
      await client.connect(clientSide);
      const result = await client.callTool({ name: "show_history", arguments: { history_id: "h1", limit: 5 } });
      return JSON.parse((result.content as { text: string }[])[0]!.text).data;
    };
    expect((await shown(false)).upload_endpoint).toBe(TUS_ENDPOINT);
    expect((await shown(true)).upload_endpoint).toBeUndefined();
  });

  it("is told by show_history whether the history takes uploads: the user's own, and live", async () => {
    const shown = async (user: string, history: Record<string, unknown> = {}) => {
      const galaxy = createGalaxyContext({
        baseUrl: "http://galaxy.invalid",
        apiKey: "k",
        fetchImpl: async (request) => {
          const url = new URL(request instanceof Request ? request.url : String(request));
          if (url.pathname === "/api/histories/h1/contents") return Response.json({ contents, stats: { total_matches: contents.length } });
          if (url.pathname === "/api/histories/h1") return Response.json({ id: "h1", name: "RNA-seq run", user_id: "u1", ...history });
          if (url.pathname === "/api/users/current") return Response.json({ id: user });
          return new Response("not found", { status: 404 });
        },
      });
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await buildServer(galaxy, { apps: true, allowLocalFiles: false }).connect(serverSide);
      const client = new Client({ name: "apps-test", version: "0" });
      await client.connect(clientSide);
      const result = await client.callTool({ name: "show_history", arguments: { history_id: "h1", limit: 5 } });
      return JSON.parse((result.content as { text: string }[])[0]!.text).data.history_uploadable;
    };
    expect(await shown("u1")).toBe(true);
    expect(await shown("u2")).toBe(false);
    expect(await shown("u1", { archived: true })).toBe(false);
    expect(await shown("u1", { deleted: true })).toBe(false);
  });

  it("probes again when a reused frame is handed another Galaxy's route, and forgets the last history's answer", async () => {
    const B = "http://other.invalid/api/upload/resumable_upload/";
    const asked: string[] = [];
    const card = await probed(async (url) => {
      asked.push(url);
      return url.startsWith(B) ? Promise.reject(new TypeError("Failed to fetch")) : notThere();
    });
    expect(card.button("Upload file")).toBeDefined();
    await card.deliver({ method: "ui/notifications/tool-result", params: toolResult({ history_id: "h2", contents, upload_endpoint: B, history_uploadable: true }) });
    expect(asked).toEqual([TUS_PROBE, `${B}probe`, B]);
    expect(card.button("Upload file")).toBeUndefined();
    // Back on the first route, a result that does not say the history takes uploads shows no button.
    await card.deliver({ method: "ui/notifications/tool-result", params: toolResult({ history_id: "h1", contents, upload_endpoint: TUS_ENDPOINT }) });
    expect(card.button("Upload file")).toBeUndefined();
  });

  it("offers no upload into a history whose result came before its input", async () => {
    // A reused frame shows h2's result, but its opening arguments still name h1.
    const card = await probed(async () => notThere());
    await card.deliver({ method: "ui/notifications/tool-result", params: toolResult({ history_id: "h2", contents, upload_endpoint: TUS_ENDPOINT, history_uploadable: true }) });
    expect(card.button("Upload file")).toBeUndefined();
    // The input for h2 that follows cannot tell that result was its answer.
    await card.deliver({ method: "ui/notifications/tool-input", params: { arguments: { history_id: "h2" } } });
    expect(card.button("Upload file")).toBeUndefined();
    // A result after it is.
    await card.deliver({ method: "ui/notifications/tool-result", params: toolResult({ history_id: "h2", contents, upload_endpoint: TUS_ENDPOINT, history_uploadable: true }) });
    expect(card.button("Upload file")).toBeDefined();
  });

  it("keeps the answer of the latest probe when a frame is handed one route, another, then the first again", async () => {
    const B = "http://other.invalid/api/upload/resumable_upload/";
    const pending: ((response: Response) => void)[] = [];
    let first = true;
    const card = runCard(cardPage(historyCard, "galaxy.invalid", true), (url) => {
      if (url.startsWith(B)) return Promise.reject(new TypeError("Failed to fetch"));
      if (first) {
        first = false;
        // The first probe of the first route is slow, and fails in the end.
        return new Promise((resolve) => pending.push(resolve));
      }
      return Promise.resolve(notThere());
    });
    await card.initialize();
    const result = (endpoint: string) => toolResult({ history_id: "h1", contents, upload_endpoint: endpoint, history_uploadable: true });
    const input = () => card.deliver({ method: "ui/notifications/tool-input", params: { arguments: { history_id: "h1" } } });
    await card.open({ history_id: "h1" }, { history_id: "h1", contents, upload_endpoint: TUS_ENDPOINT, history_uploadable: true }, null);
    await input();
    await card.deliver({ method: "ui/notifications/tool-result", params: result(B) });
    await input();
    await card.deliver({ method: "ui/notifications/tool-result", params: result(TUS_ENDPOINT) });
    expect(card.button("Upload file")).toBeDefined();
    pending[0]!(new Response(null, { status: 403 }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(card.button("Upload file")).toBeDefined();
  });

  it("probes again on Retry when the last probe of the same route failed", async () => {
    let probes = 0;
    const card = runCard(cardPage(historyCard, "galaxy.invalid", true), async () => {
      probes++;
      // The first probe's HEAD and OPTIONS both fail.
      return probes <= 2 ? Promise.reject(new TypeError("Failed to fetch")) : notThere();
    });
    await card.initialize();
    const data = { history_id: "h1", contents, upload_endpoint: TUS_ENDPOINT, history_uploadable: true };
    await card.open({ history_id: "h1" }, data, null);
    expect(card.button("Upload file")).toBeUndefined();
    await card.deliver({ method: "ui/notifications/tool-result", params: { isError: true, content: [{ type: "text", text: "Galaxy is busy" }] } });
    const retrying = card.click("Retry");
    await card.deliver({ id: card.sent.at(-1)!.id, result: toolResult(data) });
    await retrying;
    expect(probes).toBe(3);
    expect(card.button("Upload file")).toBeDefined();
  });

  it("leaves the button out of a history that takes no uploads, though Galaxy is reachable", async () => {
    const card = await probed(async () => notThere(), { upload_endpoint: TUS_ENDPOINT, history_uploadable: false });
    expect(card.button("Upload file")).toBeUndefined();
  });

  it("names the route without anything in the configured URL that could carry a secret", async () => {
    // The client reads as before; only the address the server holds has changed.
    const secret = { ...ctx, baseUrl: "https://user:pw@galaxy.invalid/sub/?key=s3cret#frag" };
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await buildServer(secret, { apps: true, allowLocalFiles: false }).connect(serverSide);
    const client = new Client({ name: "apps-test", version: "0" });
    await client.connect(clientSide);
    const result = await client.callTool({ name: "show_history", arguments: { history_id: "h1", limit: 5 } });
    const { upload_endpoint } = JSON.parse((result.content as { text: string }[])[0]!.text).data;
    expect(upload_endpoint).toBe("https://galaxy.invalid/sub/api/upload/resumable_upload/");
  });

  it("names the route on an internationalised host in its ASCII form", async () => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await buildServer({ ...ctx, baseUrl: "https://bücher.example/" }, { apps: true, allowLocalFiles: false }).connect(serverSide);
    const client = new Client({ name: "apps-test", version: "0" });
    await client.connect(clientSide);
    const result = await client.callTool({ name: "show_history", arguments: { history_id: "h1", limit: 5 } });
    const { upload_endpoint } = JSON.parse((result.content as { text: string }[])[0]!.text).data;
    expect(upload_endpoint).toBe("https://xn--bcher-kva.example/api/upload/resumable_upload/");
  });

  it("keeps a long history's result within the output budget with the route added", async () => {
    let rows: unknown[] = [];
    const long = createGalaxyContext({
      baseUrl: "http://galaxy.invalid",
      apiKey: "k",
      fetchImpl: async (request) => {
        const url = new URL(request instanceof Request ? request.url : String(request));
        if (url.pathname === "/api/histories/h9/contents") return Response.json({ contents: rows, stats: { total_matches: rows.length } });
        // The history's name and owner come in beside the read, and count in the budget too.
        if (url.pathname === "/api/histories/h9") return Response.json({ id: "h9", name: "A long-running RNA-seq history ".repeat(4), user_id: "u1" });
        if (url.pathname === "/api/users/current") return Response.json({ id: "u1" });
        return new Response("not found", { status: 404 });
      },
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await buildServer(long, { apps: true, allowLocalFiles: false }).connect(serverSide);
    const client = new Client({ name: "apps-test", version: "0" });
    await client.connect(clientSide);
    // Names of every length over a row's worth, so some page is cut to just under the budget.
    for (let length = 400; length < 520; length++) {
      rows = Array.from({ length: 100 }, (_, i) => ({ ...contents[0], id: `d${i}`, hid: i + 1, name: "n".repeat(length) }));
      const result = await client.callTool({ name: "show_history", arguments: { history_id: "h9", limit: 100 } });
      const text = (result.content as { text: string }[])[0]!.text;
      expect(JSON.parse(text).data).toMatchObject({ upload_endpoint: TUS_ENDPOINT, history_name: expect.any(String), history_uploadable: true });
      expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(OUTPUT_BUDGET_BYTES);
    }
  });
});
