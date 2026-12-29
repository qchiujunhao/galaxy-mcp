/**
 * A Galaxy page as a card shows it: its markdown, and the datasets its directives name.
 *
 * markdown-it, which Galaxy's client uses too, reads the markdown with HTML off. What it finds is
 * drawn node by node from the short list below, so nothing a page's author wrote becomes markup:
 * the text can come from anyone who shares a page.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { CardSpec } from "./card-page.js";
import { FIGURES, readFigure, showDataset } from "./cards.js";

export const PAGE_CARD_URI = "ui://galaxy/page.html";

/** markdown-it for the card's page. An inline script ends at the first closing tag, so none may be in it. */
function markdownLibrary(): string {
  const file = createRequire(import.meta.url).resolve("markdown-it/browser");
  return readFileSync(file, "utf8").replaceAll("</script", "<\\/script");
}

/** Of a dataset in a page: a glimpse, with a header line for a table. */
const PREVIEW_LINES = 10;
/** The datasets of a page that are read as soon as it opens. The rest wait for the user. */
const READ_AT_ONCE = 6;

/**
 * Page-side `(page, args) => ({ nodes, close })`, over the card page's own `el`, `openLink`,
 * `readBytes`, `imageFigure`, `pdfFigure` and `reading`.
 */
const showPage = `(page, args) => {
  if (page?.id !== args.page_id) throw new Error("Galaxy's answer was not for this page.");
  // What the row says of the page is as new as the text under it.
  Object.assign(view.items[opened], page);
  const TAGS = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "blockquote", "strong", "em", "s", "table", "thead", "tbody", "tr", "th", "td"]);
  const FIGURES = ${JSON.stringify(FIGURES)};
  const showDataset = ${showDataset};
  const closers = [];
  const ticket = reading;
  let line = Promise.resolve(); // one dataset is read at a time
  let read = 0;

  const said = (text) => el("p", { className: "message" }, text);
  /** A link the host opens. The frame itself never goes anywhere. */
  function link(address, ...children) {
    let url = null;
    try { url = new URL(address); } catch { /* A path within Galaxy, or an anchor: not an address the card can open. */ }
    if (!url || !["http:", "https:"].includes(url.protocol)) return el("span", {}, ...children);
    if (!canOpenLinks) return el("span", {}, ...children, " (" + url.href + ")");
    return el("button", { type: "button", className: "text-link", title: url.href, onclick: () => { openLink(url.href); } }, ...children);
  }

  /** name(key=value, key="value") as Galaxy writes a directive. */
  function directive(text) {
    const call = text.trim().match(/^(\\w+)\\s*\\(([\\s\\S]*)\\)$/);
    if (!call) return null;
    const args = {};
    for (const [, key, double, single, bare] of call[2].matchAll(/([\\w|]+)\\s*=\\s*(?:"([^"]+)"|'([^']+)'|([\\w-]+))/g)) args[key] = double ?? single ?? bare;
    return { name: call[1], args };
  }

  /** What Galaxy holds of a dataset, drawn as the directive asks: whole as a figure, or its first lines. */
  async function drawDataset(id, view, current) {
    const lines = view === "content" || view === "table" ? { include_preview: true, preview_lines: ${PREVIEW_LINES} } : {};
    const args = { dataset_id: id, ...lines, ...(kept.server !== undefined && { server: kept.server }) };
    const answer = envelope(await request("tools/call", { name: DATASET_TOOL, arguments: args }));
    if (answer.server !== kept.server) throw new Error("The answer came from another Galaxy.");
    const { dataset: item, preview } = answer.data;
    if (item?.id !== id) throw new Error("Galaxy's answer was not for this dataset.");
    if (view === "name") return { nodes: [el("p", {}, item.name)] };
    if (view === "type") return { nodes: [el("p", {}, item.extension)] };
    if (view === "info") return { nodes: [el("p", {}, [item.name, item.extension, bytes(item.file_size), item.state].filter(Boolean).join(" \\u00b7 "))] };
    const type = FIGURES[item.extension];
    if (type && item.state === "ok" && !item.purged && FIGURE_TOOL) {
      if (item.file_size > FIGURE_MAX) throw new Error("This figure is " + bytes(item.file_size) + ", too large to show here.");
      const pdf = type === "application/pdf";
      const data = await readBytes(FIGURE_TOOL, { dataset_id: id, extension: item.extension }, current);
      return pdf ? pdfFigure(data) : { nodes: await imageFigure(data, type, item.name) };
    }
    if (item.extension === "html" && !item.purged) return { nodes: [said("An HTML report, which the card does not show.")] };
    const rows = view === "table" && item.state === "ok" && preview?.lines ? preview.lines.replace(/\\n$/, "").split("\\n").map((row) => row.split("\\t")) : [];
    if (rows.length === 0 || rows[0].length < 2) return { nodes: showDataset(answer.data, args) };
    const table = el("div", { className: "table", tabIndex: 0 }, el("table", {}, ...rows.map((row) => el("tr", {}, ...row.map((cell) => el("td", {}, cell))))));
    const cut = preview.truncated || preview.content_truncated_by_galaxy;
    return { nodes: [table, cut ? said("Only the start of the dataset is shown.") : null] };
  }

  /** A dataset in its place: read now, or when the user asks. */
  function dataset(id, title, view) {
    const box = el("div", { className: "embed" });
    const heading = title ? [el("b", {}, title)] : [];
    const load = () => {
      box.replaceChildren(...heading, said("Loading\\u2026"));
      line = line.then(async () => {
        if (ticket !== reading) return;
        try {
          const drawn = await drawDataset(id, view, () => ticket === reading);
          if (ticket !== reading) return drawn?.close?.();
          if (drawn.close) closers.push(drawn.close);
          box.replaceChildren(...heading, ...drawn.nodes.filter(Boolean));
        } catch (error) {
          if (ticket !== reading) return;
          box.replaceChildren(...heading, el("p", { className: "error" }, error.message), el("button", { type: "button", className: "link", onclick: load }, "Retry"));
        }
      });
    };
    if (!canCallTools || !DATASET_TOOL) box.replaceChildren(...heading, said("Galaxy shows a dataset here."));
    else if (read++ < ${READ_AT_ONCE}) load();
    else box.replaceChildren(...heading, el("button", { type: "button", className: "link", onclick: load }, "Show this dataset"));
    return box;
  }

  /** What a directive the card does not draw would show in Galaxy. */
  const elsewhere = (name) => "Galaxy shows " + (
    name.startsWith("workflow") ? "a workflow" : name.startsWith("invocation") ? "a workflow run"
    : name.startsWith("job") || name.startsWith("tool") ? "details of a job"
    : name === "history_dataset_collection_display" ? "a collection" : name === "history_link" ? "a link to a history"
    : name === "visualization" || name === "vega" || name === "vitessce" ? "a chart" : "something"
  ) + " here.";

  function block(call) {
    if (!call) return said("Galaxy shows something here.");
    const { name, args } = call;
    const id = args.history_dataset_id;
    // A path names one file of a composite dataset, which these reads do not reach.
    if (id && !args.path && /^history_dataset_(as_image|as_table|display|embedded|peek|info|name|type|link)$/.test(name)) {
      const view = { as_table: "table", name: "name", link: "name", type: "type", info: "info" }[name.slice("history_dataset_".length)] ?? "content";
      return dataset(id, args.title || (name === "history_dataset_link" ? args.label : ""), view);
    }
    return said(elsewhere(name));
  }

  /** Text, with Galaxy's inline directives set apart: \${galaxy name(...)}. */
  function words(text) {
    return text.split(/(\\$\\{galaxy\\s[^}]*\\})/).filter(Boolean).map((part) => {
      if (!part.startsWith("\${galaxy")) return part;
      const call = directive(part.slice(8, -1));
      if (call?.name === "history_dataset_as_image") return block(call);
      return el("span", { className: "inline-embed" }, call ? call.name.replaceAll("_", " ") : "Galaxy");
    });
  }

  /** markdown-it's flat list of tokens as nodes. An opening token's children run to its closing one. */
  function draw(tokens) {
    const root = el("div");
    const open = [root];
    for (const token of tokens) {
      const at = open.at(-1);
      if (token.type === "inline") at.append(...draw(token.children).childNodes);
      else if (token.type === "text") at.append(...words(token.content));
      else if (token.type === "softbreak") at.append(" ");
      else if (token.type === "hardbreak") at.append(el("br"));
      else if (token.type === "hr") at.append(el("hr"));
      else if (token.type === "code_inline") at.append(el("code", {}, token.content));
      else if (token.type === "fence" && token.info.trim() === "galaxy") at.append(block(directive(token.content)));
      else if (token.type === "fence" && ["vega", "vitessce", "visualization"].includes(token.info.trim())) at.append(said(elsewhere(token.info.trim())));
      else if (token.type === "fence" || token.type === "code_block") at.append(el("pre", {}, token.content));
      // An image from elsewhere is not loaded: that would tell its server who reads the page.
      else if (token.type === "image") at.append(link(token.attrGet("src"), "Image: " + (token.content || "no description")));
      else if (token.type === "link_open") open.push(Object.assign(el("span"), { address: token.attrGet("href") }));
      else if (token.type === "link_close") {
        const inside = open.pop();
        open.at(-1).append(link(inside.address, ...inside.childNodes));
      } else if (token.nesting === 1) {
        // A paragraph markdown-it hides is a tight list item's: only its words are drawn.
        open.push(token.hidden || !TAGS.has(token.tag) ? el("span") : el(token.tag, token.tag === "ol" && token.attrGet("start") ? { start: Number(token.attrGet("start")) } : {}));
        at.append(open.at(-1));
      } else if (token.nesting === -1) open.pop();
      else if (token.content) at.append(token.content);
    }
    return root;
  }

  const refresh = canCallTools ? el("button", { type: "button", className: "link", onclick: () => { readContent(true); } }, "Refresh") : null;
  if (page.content_format !== "markdown") return { nodes: [said("This page is written in HTML, which the card does not show.")] };
  if (!page.content_editor?.trim()) return { nodes: [said("This page is empty."), refresh].filter(Boolean) };
  const text = el("div", { className: "text" }, ...draw(markdownit({ html: false }).parse(page.content_editor, {})).childNodes);
  const box = el("div", { className: "document" }, text);
  const more = el("button", { type: "button", className: "link", hidden: true, onclick: () => {
    const whole = box.className === "document";
    box.className = whole ? "document whole" : "document";
    more.textContent = whole ? "Show less" : "Show all";
  } }, "Show all");
  // Offered only where there is more: pictures arrive after the text and make it longer.
  const measure = new ResizeObserver(() => { more.hidden = box.className === "document" && text.offsetHeight <= box.clientHeight; });
  measure.observe(text);
  return { nodes: [box, el("div", { className: "actions paging" }, more, refresh)], close: () => { measure.disconnect(); for (const close of closers) close(); } };
}`;

/**
 * One page, open, with the other notebooks of its history a step back. The page that opened the
 * card is drawn from the result itself; another one, or a newer copy, is read when asked for.
 */
export const pageCard: CardSpec = {
  uri: PAGE_CARD_URI,
  title: "Galaxy page",
  openTool: "get_page",
  keep: [],
  library: markdownLibrary,
  read: `(answer) => {
    const page = answer.data;
    const items = [page, ...(page.other_notebooks || [])];
    return {
      items,
      total: items.length,
      nextOffset: null,
      title: page.history_id ? "Galaxy notebook" : "Galaxy report",
      scope: page.history_name ? "History \\u201c" + page.history_name + "\\u201d" : "",
      history: { id: page.history_id, name: page.history_name },
    };
  }`,
  row: `(page) => ({
    name: page.title || "Untitled",
    meta: [],
    side: [galaxyDate(page.update_time) && "Updated " + galaxyDate(page.update_time)],
    detail: [
      ["Updated", galaxyTime(page.update_time)],
      ["Last edit by", { agent: "an assistant", user: page.username, restore: page.username + ", restoring an older version" }[page.edit_source]],
      ["ID", page.id],
    ],
    content: { page_id: page.id },
    held: page.content_format === undefined ? undefined : page,
    leads: true,
    url: page.url,
    refers: { type: page.history_id ? "notebook" : "report", id: page.id },
  })`,
  content: { tool: "get_page", show: showPage },
  datasets: { tool: "get_dataset_details" },
  figure: readFigure,
  openSingle: true,
  empty: "No page.",
};
