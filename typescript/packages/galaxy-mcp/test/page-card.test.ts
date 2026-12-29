import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createGalaxyContext } from "@galaxyproject/galaxy-ops";
import { cardPage } from "../src/apps/card-page";
import { pageCard } from "../src/apps/page-card";
import { buildServer } from "../src/server";
import { runCard, toolResult } from "./card-host";

const fence = (directive: string) => "```galaxy\n" + directive + "\n```\n\n";
const page = (content_editor: string, more = {}) => ({
  id: "p1", title: "Notes", content_format: "markdown", content_editor, history_id: "h1", history_name: "Yeast",
  update_time: "2026-12-01T10:00:00", url: "https://galaxy.example/histories/h1/pages/p1?displayOnly=true", other_notebooks: [], ...more,
});

async function open(data: Record<string, unknown>, host = {}) {
  const card = runCard(cardPage(pageCard, "galaxy.example", "https://galaxy.example/"));
  await card.initialize({}, { openLinks: {}, updateModelContext: { text: {} }, ...host });
  await card.open({ page_id: "p1" }, data, null);
  return card;
}
const calls = (card: ReturnType<typeof runCard>) => card.sent.filter((m) => m.method === "tools/call");
const context = (card: ReturnType<typeof runCard>) => card.sent.filter((m) => m.method === "ui/update-model-context").at(-1)!.params.content[0].text;
const tags = (card: ReturnType<typeof runCard>, tag: string) => card.root.all((n) => n.tag === tag);

describe("a page's card", () => {
  it("draws the page it was opened with, without reading it again", async () => {
    const card = await open(page("# Title\n\nSome **bold** words.\n\n1. one\n2. two\n\n| a | b |\n|---|---|\n| 1 | 2 |"));
    expect(calls(card)).toEqual([]);
    expect(tags(card, "h1").map((n) => n.text)).toContain("Title");
    expect(tags(card, "strong").map((n) => n.text)).toEqual(["bold"]);
    expect(tags(card, "td").map((n) => n.text)).toEqual(["1", "2"]);
  });

  it("keeps HTML as text, opens only web links, and loads no image from elsewhere", async () => {
    const card = await open(page("<img src=x onerror=alert(1)>\n\n<script>alert(1)</script>\n\n[bad](javascript:alert(1)) [good](https://example.org/a) [here](/histories)\n\n![dot](https://evil.example/p.png)"));
    expect(card.root.text).toContain("<img src=x onerror=alert(1)>");
    expect(card.root.text).toContain("<script>alert(1)</script>");
    expect(tags(card, "img").filter((n) => JSON.stringify(n).includes("evil"))).toEqual([]);
    expect(tags(card, "script")).toEqual([]);
    expect(card.root.all((n) => n.className === "text-link").map((n) => n.text)).toEqual(["good", "Image: dot"]);
    void card.click("good");
    expect(card.sent.at(-1)).toMatchObject({ method: "ui/open-link", params: { url: "https://example.org/a" } });
  });

  it("draws a table where the page has one, and names what it does not draw", async () => {
    const card = await open(page(fence('history_dataset_as_table(history_dataset_id=d1, title="Genes")') + fence("workflow_display(workflow_id=w1)")));
    const [call] = calls(card);
    expect(call!.params).toEqual({ name: "get_dataset_details", arguments: { dataset_id: "d1", include_preview: true, preview_lines: 10 } });
    await card.deliver({ id: call!.id, result: toolResult({ dataset: { id: "d1", name: "t", extension: "tabular", state: "ok" }, preview: { lines: "gene\tfold\nBNA4\t2\n", truncated: true } }) });
    expect(tags(card, "td").map((n) => n.text)).toEqual(["gene", "fold", "BNA4", "2"]);
    expect(card.root.text).toContain("Genes");
    expect(card.root.text).toContain("Only the start of the dataset is shown.");
    expect(card.root.text).toContain("Galaxy shows a workflow here.");
  });

  it("reads datasets one at a time, six at most until asked, and carries on past one that fails", async () => {
    const card = await open(page(Array.from({ length: 7 }, (_, n) => fence(`history_dataset_name(history_dataset_id=d${n})`)).join("")));
    for (let n = 0; n < 6; n++) {
      expect(calls(card)).toHaveLength(n + 1);
      const { id } = calls(card)[n]!;
      await card.deliver({ id, result: n === 0 ? toolResult({ dataset: { id: "another" } }) : toolResult({ dataset: { id: `d${n}`, name: `name ${n}` } }) });
    }
    expect(calls(card)).toHaveLength(6);
    expect(card.root.text).toContain("Galaxy's answer was not for this dataset.");
    expect(card.root.text).toContain("name 5");
    void card.click("Show this dataset");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls(card)[6]!.params.arguments.dataset_id).toBe("d6");
  });

  it("tells the model which notebook is open, never what it says", async () => {
    const other = { id: "p2", title: "Other", update_time: "2026-12-01T10:00:00", history_id: "h1", url: null };
    const card = await open(page("secret words", { other_notebooks: [other] }));
    expect(context(card)).toContain('{"type":"notebook","id":"p1","name":"Notes","history_id":"h1","history_name":"Yeast"}');
    expect(context(card)).not.toContain("secret");
    await card.click("Back");
    expect(card.rows()).toEqual(["Notes", "Other"]);
    void card.root.all((n) => n.tag === "button" && n.className === "row")[1]!.listeners.click!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const read = calls(card).at(-1)!;
    expect(read.params).toEqual({ name: "get_page", arguments: { page_id: "p2" } });
    await card.deliver({ id: read.id, result: toolResult({ ...page("Other text"), id: "p2", title: "Other" }) });
    expect(card.root.text).toContain("Other text");
    expect(context(card)).toContain('"id":"p2","name":"Other"');
  });

  it("shows an edit when refreshed, also of a page that was empty", async () => {
    const card = await open(page(""));
    expect(card.root.text).toContain("This page is empty.");
    void card.click("Refresh");
    await new Promise((resolve) => setTimeout(resolve, 0));
    await card.deliver({ id: calls(card).at(-1)!.id, result: toolResult(page("New words", { title: "Renamed" })) });
    expect(card.root.text).toContain("New words");
    expect(card.root.text).toContain("Renamed");
  });

  it("says an HTML page is one", async () => {
    expect((await open(page("<p>x</p>", { content_format: "html" }))).root.text).toContain("This page is written in HTML, which the card does not show.");
  });
});

describe("show_page", () => {
  const show = async (historyId: string | null, namesHistory = true) => {
    const ctx = createGalaxyContext({
      baseUrl: "http://galaxy.invalid", apiKey: "k",
      fetchImpl: async (request) => {
        const { pathname } = new URL((request as Request).url);
        const one = { id: "p1", title: "Notes", content_format: "markdown", content: "x", content_editor: "x", history_id: historyId };
        if (pathname === "/api/pages/p1") return Response.json(one);
        if (pathname === "/api/pages") return Response.json([one, { id: "p2", title: "Other", history_id: historyId }]);
        if (pathname === "/api/version") return Response.json({ version_major: "26.1" });
        return namesHistory ? Response.json({ id: "h1", name: "Yeast" }) : Response.json({ err_msg: "no" }, { status: 403 });
      },
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await buildServer(ctx, { apps: true }).connect(serverSide);
    const client = new Client({ name: "page-test", version: "0" });
    await client.connect(clientSide);
    const result = await client.callTool({ name: "show_page", arguments: { page_id: "p1" } });
    return JSON.parse((result.content as { text: string }[])[0]!.text).data;
  };

  it("adds a notebook's history and its other notebooks to what get_page returns", async () => {
    const data = await show("h1");
    expect(data).toMatchObject({ id: "p1", content_editor: "x", history_name: "Yeast" });
    expect(data.other_notebooks.map((other: { id: string }) => other.id)).toEqual(["p2"]);
  });

  it("adds nothing to a report, and shows a notebook whose history will not give its name", async () => {
    expect(await show(null)).not.toHaveProperty("other_notebooks");
    expect(await show("h1", false)).not.toHaveProperty("history_name");
  });
});
