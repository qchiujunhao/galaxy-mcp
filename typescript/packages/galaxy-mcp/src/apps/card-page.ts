/**
 * The page behind each MCP Apps card: a compact list the user can page, collapse and open.
 *
 * The host renders the page in a sandboxed frame when a `show_*` tool returns, and hands it that
 * tool's arguments and result. The card holds no credential and reads Galaxy only through the
 * host: "Show more" first reveals rows it already has, then asks the host to call the card's read
 * tool for the next page (from the result's `next_offset`, with the arguments the card was opened
 * with). The page has no external scripts, styles or images. The one time a card reaches Galaxy
 * itself is a card that takes uploads sending the user's file to its upload address; see `upload`.
 *
 * Protocol: https://github.com/modelcontextprotocol/ext-apps (`ui/initialize`,
 * `ui/notifications/tool-input` and `tool-result`, `tools/call`, `ui/request-display-mode`,
 * `ui/resource-teardown`, `ui/notifications/size-changed`).
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const MIME_TYPE = "text/html;profile=mcp-app";

export interface CardSpec {
  uri: string;
  title: string;
  /** The read tool "Show more" calls once the rows the card holds run out. Absent: nothing to fetch. */
  pageTool?: string;
  /** The tool Retry calls, with the opening call's arguments, when that call failed. */
  openTool?: string;
  /** Arguments of the opening call to repeat on every page, by their wire names. */
  keep: string[];
  /**
   * Page-side JavaScript: `(envelope, kept) => ({ items, total, nextOffset, scope, caption, title })`.
   * `total` and `nextOffset` are null when unknown or when there is nothing more to fetch. `title`
   * heads the card in place of its own when the result names what is shown.
   */
  read: string;
  /**
   * Page-side JavaScript:
   * `(item) => ({ name, number, kind, meta: [string], state, side: [string], detail: [[label, value]] })`.
   * `number` is the item's place in its history, shown before the name. `kind` is a few letters for
   * the tile that leads the row; rows without one have no tile. `meta` goes under the name; `state`,
   * Galaxy's own word for it, and `side` go at the row's end. Rows without `detail` cannot be
   * opened.
   */
  row: string;
  empty: string;
  /**
   * Offer an Upload file button that adds a file from the user's device to the history the card
   * shows, when that result answers the host's last input (see `canUpload`). Shown only where the server offers start_file_upload and
   * finish_file_upload, which is when `registerCard` is given the Galaxy origins to reach, and only
   * once the frame has reached the tus endpoint the opening result names as `upload_endpoint`.
   */
  upload?: boolean;
}

const STEP = 5;
const FETCH = 20;

/**
 * A Galaxy's address as a card shows it: the host, and any path the Galaxy is served under.
 * Nothing for an address that is not a URL, which a card then leaves out.
 */
export function galaxyLabel(baseUrl: string | undefined): string | undefined {
  try {
    const url = new URL(baseUrl ?? "");
    return url.host + url.pathname.replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

/**
 * The page for one card. `galaxy` names the Galaxy it shows, under its title. With several
 * Galaxies it is a label for each server name, and the card shows the one its result came from.
 */
export function cardPage(card: CardSpec, galaxy?: string | Record<string, string>, uploads = false): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${card.title}</title>
<style>
  /* Quiet and neutral: colour only for a state. */
  :root {
    color-scheme: light dark;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "Helvetica Neue", sans-serif;
    --text: light-dark(#1d1d1f, #f5f5f7);
    --secondary: light-dark(#6e6e73, #a1a1a6);
    --surface: light-dark(rgba(255, 255, 255, .94), rgba(28, 28, 30, .96));
    --row: light-dark(rgba(0, 0, 0, .025), rgba(255, 255, 255, .045));
    --hover: light-dark(rgba(0, 0, 0, .04), rgba(255, 255, 255, .06));
    --line: light-dark(rgba(0, 0, 0, .08), rgba(255, 255, 255, .11));
    --strong: light-dark(rgba(0, 0, 0, .16), rgba(255, 255, 255, .2));
    --good: light-dark(#248a3d, #30d158);
    --busy: light-dark(#9a6700, #ffd60a);
    --bad: light-dark(#d70015, #ff453a);
  }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 6px; color: var(--text); background: transparent; }
  p { margin: 0; }
  .card { padding: 14px; border: 1px solid var(--line); border-radius: 12px; background: var(--surface); box-shadow: 0 1px 2px light-dark(rgba(0, 0, 0, .04), rgba(0, 0, 0, .3)); overflow: hidden; }
  header { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
  .brand { display: flex; align-items: center; gap: 10px; min-width: 0; }
  .mark { flex: none; display: grid; place-items: center; width: 34px; height: 34px; border: 1px solid var(--line); border-radius: 10px; background: #fff; }
  .mark svg { display: block; width: 26px; height: auto; }
  .heading { display: grid; min-width: 0; }
  .title { font-size: 1.02rem; font-weight: 600; letter-spacing: -.025em; line-height: 1.25; overflow-wrap: anywhere; }
  .origin { margin-top: 1px; color: var(--secondary); font-size: .76rem; overflow-wrap: anywhere; }
  .header-actions { display: flex; flex: none; align-items: center; gap: 8px; }
  .status, .message { margin-top: 10px; color: var(--secondary); font-size: .82rem; line-height: 1.4; }
  .note { margin-top: 10px; padding: 8px 10px; border-radius: 8px; background: var(--row); font-size: .82rem; line-height: 1.4; }
  .note b { margin-right: 8px; font-weight: 600; }
  ul { margin: 10px 0 0; padding: 0; border-top: 1px solid var(--line); list-style: none; }
  li { min-width: 0; border-bottom: 1px solid var(--line); }
  .row { display: flex; align-items: center; gap: 12px; width: 100%; min-width: 0; padding: 7px 4px; border: 0; border-radius: 8px; background: transparent; color: inherit; font: inherit; text-align: left; }
  button.row { cursor: pointer; }
  button.row:hover { background: var(--hover); }
  .kind { flex: none; display: grid; place-items: center; width: 32px; height: 32px; border-radius: 8px; background: var(--row); color: var(--secondary); font: 600 .6rem/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: .02em; }
  .name { flex: 1; min-width: 0; overflow: hidden; font-size: .92rem; font-weight: 550; letter-spacing: -.012em; line-height: 1.3; text-overflow: ellipsis; white-space: nowrap; }
  .hid { margin-right: 6px; color: var(--secondary); font-weight: 400; font-variant-numeric: tabular-nums; }
  .meta { display: block; margin-top: 1px; overflow: hidden; color: var(--secondary); font-size: .75rem; font-weight: 400; letter-spacing: 0; text-overflow: ellipsis; }
  .side { flex: none; display: grid; gap: 1px; color: var(--secondary); font-size: .72rem; line-height: 1.25; text-align: right; overflow-wrap: anywhere; }
  .state { font-size: .76rem; font-weight: 500; }
  /* A state in the colour Galaxy's history panel gives it: done, at work, failed. Waiting stays plain. */
  .state.ok { color: var(--good); }
  .state.running, .state.setting_metadata, .state.upload { color: var(--busy); }
  .state.error, .state.failed, .state.failed_metadata, .state.discarded { color: var(--bad); }
  p.error { margin-top: 10px; color: var(--bad); font-size: .82rem; line-height: 1.4; }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
  .actions.paging { justify-content: center; }
  button.link { min-height: 28px; padding: 3px 10px; border: 1px solid var(--strong); border-radius: 8px; background: var(--surface); color: var(--text); font: inherit; font-size: .78rem; font-weight: 500; cursor: pointer; }
  button.link:hover:not(:disabled) { background: var(--hover); }
  button.link:disabled { color: var(--secondary); background: var(--row); cursor: default; }
  button:focus-visible { outline: 2px solid var(--text); outline-offset: 2px; }
  .opened { display: block; margin-top: 10px; font-size: .92rem; font-weight: 550; }
  dl { display: grid; grid-template-columns: 7em minmax(0, 1fr); gap: 4px 12px; margin: 10px 0 0; font-size: .86rem; }
  dt { color: var(--secondary); }
  dd { margin: 0; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
  /* In a narrow frame the header's buttons drop under the title, and a row's end keeps each line whole. */
  @media (max-width: 520px) {
    body { padding: 4px; }
    .card { padding: 12px; border-radius: 14px; }
    header { flex-wrap: wrap; gap: 8px; }
    .row { align-items: flex-start; }
    .side span { white-space: nowrap; }
  }
</style>
</head>
<body>
<main class="card" id="card"></main>
<script>
  const STEP = ${STEP};
  const FETCH = ${FETCH};
  const PAGE_TOOL = ${JSON.stringify(card.pageTool ?? null)};
  const OPEN_TOOL = ${JSON.stringify(card.openTool ?? null)};
  const KEEP = ${JSON.stringify(card.keep)};
  const TITLE = ${JSON.stringify(card.title)};
  const GALAXY = ${JSON.stringify(typeof galaxy === "string" ? galaxy : null)};
  const ORIGINS = ${JSON.stringify(typeof galaxy === "object" ? galaxy : {})};
  const EMPTY = ${JSON.stringify(card.empty)};
  const UPLOADS = ${uploads && card.upload === true};
  const read = ${card.read};
  const rowOf = ${card.row};
  const root = document.getElementById("card");
  const pending = new Map();
  let nextId = 1;
  let canCallTools = false;
  let displayModes = [];
  let displayMode = "inline";
  // What the card holds and shows. Showing fewer rows never forgets rows or moves the cursor.
  const kept = {};
  let opening = {}; // the opening call's arguments, for Retry
  let view = null; // { items, total, nextOffset, scope, caption, title } once a result arrives
  let shown = STEP;
  let collapsed = false;
  let opened = null; // index of the row whose detail is open
  let loading = false;
  let failure = null;
  let origin = GALAXY;
  let uploadEndpoint = null; // Galaxy's tus endpoint, from the opening result
  let probed = false;
  let probeRun = 0; // counts probes, so only the latest one's answer is kept
  let reachable = false; // whether this frame can reach that endpoint and read its answers
  let uploadable = null; // the history the last result said takes uploads (the user's own, and live), or null
  let sending = null; // { name, sent, size } while a file goes to Galaxy
  let uploaded = null; // what the last upload came to: { text, failed, place }
  let picking = null; // the Galaxy and history the card showed when Upload file was clicked
  let showing = null; // the history the last result was about
  let named = null; // the Galaxy the host's last input named, if any
  let inputs = 0; // counts the host's inputs
  let results = 0; // the host's results since its last input
  let answeredBy = null; // the Galaxy the result shown names, if any
  let fits = false; // whether the result shown answers the host's last input; see canUpload
  let views = 0; // counts results shown, so a refresh asked for before the latest one is dropped
  const picker = el("input", { type: "file", hidden: true, onchange: () => {
    const file = picker.files?.[0];
    picker.value = "";
    if (file) uploadFile(file);
  } });

  function post(message) {
    window.parent.postMessage(message, "*");
  }

  function request(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("The host did not answer."));
      }, 30000);
      pending.set(id, { resolve, reject, timer });
      post({ jsonrpc: "2.0", id, method, params });
    });
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window.parent) return;
    const message = event.data;
    if (message?.jsonrpc !== "2.0") return;
    if (message.method === undefined && pending.has(message.id)) {
      const { resolve, reject, timer } = pending.get(message.id);
      pending.delete(message.id);
      clearTimeout(timer);
      if (message.error) reject(new Error(message.error.message || "The host refused the request."));
      else resolve(message.result);
    } else if (message.method === "ui/notifications/tool-input") {
      const args = message.params?.arguments ?? {};
      opening = args;
      named = typeof args.server === "string" ? args.server : null;
      inputs++;
      results = 0;
      fits = false;
      for (const key of KEEP) if (args[key] !== undefined) kept[key] = args[key];
      // A reused frame may now open the history its last result was about.
      if (view) render();
    } else if (message.method === "ui/notifications/tool-result") {
      show(message.params);
    } else if (message.method === "ui/resource-teardown") {
      post({ jsonrpc: "2.0", id: message.id, result: {} });
    } else if (message.method === "ui/notifications/host-context-changed") {
      applyHost(message.params);
      render();
    }
  });

  /** A tool result's envelope: the JSON text this server answers with. */
  function envelope(result) {
    if (result?.isError) throw new Error(result.content?.[0]?.text || "Galaxy returned an error.");
    const text = result?.content?.find((block) => block.type === "text")?.text;
    try {
      return JSON.parse(text);
    } catch {
      // A host can hand over its own note in place of a result it found too large to pass on.
      throw new Error(text ? text.slice(0, 300) : "The result did not reach the card.");
    }
  }

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
      else if (key === "aria") for (const [name, v] of Object.entries(value)) node.setAttribute("aria-" + name, v);
      else node[key] = value;
    }
    node.append(...children.filter((child) => child !== null && child !== undefined && child !== false));
    return node;
  }

  /** Galaxy writes UTC times without a zone. */
  function parseTime(value) {
    if (!value) return null;
    const time = new Date(/[zZ]|[+-]\\d\\d:?\\d\\d$/.test(value) ? value : value + "Z");
    return Number.isNaN(time.getTime()) ? null : time;
  }

  function galaxyTime(value) {
    return parseTime(value)?.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) ?? "";
  }

  /** The day alone, for a row. */
  function galaxyDate(value) {
    return parseTime(value)?.toLocaleDateString(undefined, { dateStyle: "medium" }) ?? "";
  }

  function bytes(value) {
    if (typeof value !== "number") return "";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let n = value;
    let unit = 0;
    while (n >= 1024 && unit < units.length - 1) { n /= 1024; unit++; }
    return (unit === 0 ? n : n.toFixed(1)) + " " + units[unit];
  }

  /** The tile for a dataset: its datatype in a few letters, without what follows a sequence format. */
  function kindOf(extension) {
    const format = String(extension || "").toLowerCase();
    if (/^fast[aq]/.test(format)) return format.slice(0, 5).toUpperCase();
    // Five letters at most: the 32px tile has room for no more.
    return format === "tabular" ? "TABLE" : format.slice(0, 5).toUpperCase() || "DATA";
  }

  /**
   * Galaxy's mark, drawn here because the page carries no image: two bars and a third that fades
   * out, as in the project's own logo (galaxyLogo.duotone.svg in galaxyproject/galaxy).
   */
  function mark() {
    const shape = (tag, attributes) => {
      const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
      for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
      return node;
    };
    const bar = (x, y, width, fill, opacity = 1) => shape("rect", { x, y, width, height: 145, rx: 12, fill, opacity });
    const svg = shape("svg", { viewBox: "0 0 591 469", "aria-hidden": "true" });
    svg.append(
      bar(0, 0, 512, "#58585a"), bar(0, 162, 418, "#58585a"), bar(187, 324, 190, "#d1be04"),
      ...[0.75, 0.55, 0.38, 0.24, 0.12].map((opacity, step) => bar(365 + step * 44, 324, 50, "#d1be04", opacity)),
    );
    return el("span", { className: "mark" }, svg);
  }

  function counts() {
    if (!view) return "";
    const held = view.items.length;
    const total = typeof view.total === "number" ? view.total : view.nextOffset === null ? held : held + "+";
    return "Showing " + Math.min(shown, held) + " of " + total;
  }

  /**
   * With several Galaxies a result names the one that answered. Every later call the card makes
   * names it too, so paging or a retry never reaches another Galaxy.
   */
  function follow(answer) {
    if (typeof answer?.server !== "string") return answer;
    kept.server = answer.server;
    opening = { ...opening, server: answer.server };
    origin = ORIGINS[answer.server] ?? answer.server;
    return answer;
  }

  /**
   * A result: the host's, or one this card asked for on Retry, with the input it was asked under.
   * Only the host's first result after an input, or Retry's answer under the same input, can be
   * that input's answer.
   */
  function show(result, askedUnder) {
    const first = askedUnder === undefined ? ++results === 1 : askedUnder === inputs;
    fits = false;
    answeredBy = null;
    try {
      views++;
      const answer = follow(envelope(result));
      answeredBy = typeof answer?.server === "string" ? answer.server : null;
      // Each opening result says where uploads go and whether this history takes them; a route
      // other than the one probed is probed afresh.
      const endpoint = typeof answer?.data?.upload_endpoint === "string" ? answer.data.upload_endpoint : null;
      if (endpoint !== uploadEndpoint) {
        uploadEndpoint = endpoint;
        probed = false;
        reachable = false;
        probeRun++;
      }
      // Held as the history it was said of; the button checks it against the one the card would
      // upload into, whichever of the two arrives last.
      showing = typeof answer?.data?.history_id === "string" ? answer.data.history_id : null;
      uploadable = answer?.data?.history_uploadable === true ? showing : null;
      fits = first && showing !== null && showing === opening.history_id && (named === null || answeredBy === named);
      view = read(answer, kept);
      failure = null;
      shown = Math.min(STEP, view.items.length);
      probe();
    } catch (error) {
      view = null;
      showing = null;
      uploadable = null;
      failure = error.message;
    }
    opened = null;
    render();
  }

  async function reopen() {
    // A route whose last probe failed is asked again with the retry.
    if (!reachable) probed = false;
    loading = true;
    render();
    try {
      const asked = inputs;
      show(await request("tools/call", { name: OPEN_TOOL, arguments: opening }), asked);
    } catch (error) {
      failure = error.message;
    } finally {
      loading = false;
      render();
    }
  }

  async function showMore() {
    if (shown < view.items.length) {
      shown = Math.min(view.items.length, shown + STEP);
      return render();
    }
    if (!PAGE_TOOL || view.nextOffset === null || !canCallTools) return;
    loading = true;
    failure = null;
    render();
    try {
      const page = read(envelope(await request("tools/call", {
        name: PAGE_TOOL,
        arguments: { ...kept, limit: FETCH, offset: view.nextOffset },
      })), kept);
      view.items.push(...page.items);
      view.nextOffset = page.nextOffset;
      if (typeof page.total === "number") view.total = page.total;
      shown = Math.min(view.items.length, shown + STEP);
    } catch (error) {
      failure = error.message;
    } finally {
      loading = false;
      render();
    }
  }

  /**
   * Whether this frame can reach Galaxy's tus endpoint and read its answers, asked once per route
   * the card is handed (and again on Retry after a failed probe), before Upload file is offered. A
   * host that keeps the frame in, or a Galaxy that does not answer cross-origin requests or keeps
   * the tus headers from them, leaves the button out.
   *
   * It first asks after an upload that does not exist, with the HEAD an upload's resume uses. tusd
   * or rustus answers 404 with tus 1.0.0 readable where the headers are exposed; tusd exposes them
   * on such answers but not on OPTIONS. Galaxy's built-in tus server (tuspyserver) answers that 404
   * without the version, so OPTIONS, which it answers with one, is asked next: that serves
   * tuspyserver behind a proxy that exposes the tus headers. Galaxy alone exposes none, so it
   * never shows the button.
   */
  async function probe() {
    if (probed || !UPLOADS || !canCallTools || !uploadEndpoint) return;
    probed = true;
    const run = ++probeRun;
    const asked = uploadEndpoint;
    const ask = (method, url) =>
      fetch(url, { method, headers: { "Tus-Resumable": "1.0.0" }, credentials: "omit", redirect: "error" });
    const speaks = (response, header) => (response.headers.get(header) || "").split(",").map((v) => v.trim()).includes("1.0.0");
    try {
      // A proxy that adds the CORS headers to its 2xx answers only leaves the 404 unreadable, so
      // a refused HEAD falls through to OPTIONS too.
      const head = await ask("HEAD", asked + "probe").catch(() => null);
      let found = head !== null && (head.status === 404 || head.status === 410) && speaks(head, "Tus-Resumable");
      if (!found) {
        const options = await ask("OPTIONS", asked);
        found = options.ok && speaks(options, "Tus-Version");
      }
      // An answer to an earlier probe says nothing about the route the card is on now.
      if (run === probeRun) reachable = found;
    } catch {
      if (run === probeRun) reachable = false;
    }
    render();
  }

  /**
   * Where the card is: the Galaxy the host's last input named, the Galaxy that answered, the
   * history it asks for and the history its last result showed. An input or a result for
   * anywhere else changes it, whichever of the two arrives first.
   */
  function place() {
    return JSON.stringify([named, kept.server ?? null, kept.history_id ?? null, showing]);
  }

  /** A note about an upload, shown while the card is where it was written. */
  function note(text, failed = false) {
    uploaded = { text, failed, place: place() };
  }

  /**
   * Whether Upload file is on offer: the route answers, the history shown takes uploads, and the
   * result shown answers the host's last input. That is the first result after the input (or
   * Retry's answer to it), naming the input's history and, where the input names a Galaxy, that
   * Galaxy. A frame reused for another input can be handed results out of order; whatever cannot
   * be told apart offers no upload.
   */
  function canUpload() {
    return Boolean(UPLOADS && reachable && canCallTools && view && fits && uploadable === showing);
  }

  /**
   * The user's file, from this frame straight to Galaxy with tus: the server opens the upload and
   * makes the dataset, and the bytes never pass through it.
   */
  async function uploadFile(file) {
    if (sending) return;
    // The host may have moved the card on while the picker was open.
    if (place() !== picking) {
      note("The card moved to another history while the file was picked, so nothing was sent.", true);
      return render();
    }
    if (!fits) {
      note("The card was given a new call while the file was picked, so nothing was sent.", true);
      return render();
    }
    if (!canUpload()) {
      note("This history no longer takes uploads, so nothing was sent.", true);
      return render();
    }
    if (!file.size) {
      note("The file is empty.", true);
      return render();
    }
    // Where the file goes is fixed now: a frame reused meanwhile changes none of it.
    // The history and Galaxy of the result shown.
    const historyId = showing;
    const historyName = view.title;
    const endpoint = uploadEndpoint;
    const target = answeredBy ? { server: answeredBy } : {};
    sending = { name: file.name, sent: 0, size: file.size };
    uploaded = null;
    render();
    try {
      const started = envelope(await request("tools/call", { name: "start_file_upload", arguments: { ...target, file_name: file.name, size: file.size } })).data;
      // The file goes only to the route this card probed, whatever the result says.
      if (!onRoute(started?.upload_url, endpoint)) throw new Error("Galaxy named an upload address outside its upload route, so nothing was sent.");
      await sendFile(file, started.upload_url, started.chunk_bytes);
      const added = envelope(await request("tools/call", {
        name: "finish_file_upload",
        arguments: { ...target, history_id: historyId, session_id: started.session_id, file_name: file.name },
      })).data;
      // Named by its number, since in the default order a long history lists it out of sight.
      const hid = added?.outputs?.[0]?.hid;
      const dataset = typeof hid === "number" ? " as dataset " + hid : "";
      // The list is refreshed only if it still shows that history.
      let unrefreshed = "";
      if (place() === picking) {
        await refresh().catch((error) => {
          unrefreshed = " The list could not be refreshed: " + error.message;
        });
      }
      // Worded once the refresh is in, so a card moved meanwhile names the history.
      const here = place() === picking;
      const into = here ? dataset || " to this history" : " to " + (historyName || "the history it was picked for") + dataset;
      note("Added " + file.name + into + "." + (here ? unrefreshed : ""));
    } catch (error) {
      note(String(error.message).replace(/^Error calling tool '\\w+': /, ""), true);
    } finally {
      sending = null;
      render();
    }
  }

  /** Whether \`url\` is an upload under the probed \`endpoint\`, compared as a browser reads both. */
  function onRoute(url, endpoint) {
    try {
      const upload = new URL(url);
      const route = new URL(endpoint);
      return upload.origin === route.origin && upload.pathname.startsWith(route.pathname) && upload.pathname.length > route.pathname.length;
    } catch {
      return false;
    }
  }

  /** tus PATCH requests of at most \`chunk\` bytes, picking up from what Galaxy holds after a dropped connection. */
  async function sendFile(file, url, chunk) {
    // No redirects, as on the servers: a 307 would carry the file to wherever it points.
    const send = (method, headers = {}, body) =>
      fetch(url, { method, headers: { "Tus-Resumable": "1.0.0", ...headers }, body, credentials: "omit", redirect: "error" });
    // Before each resume a pause that doubles: 1, 2, then 4 seconds.
    const pause = (retry) => new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** (retry - 1)));
    // What a connection that keeps dropping says once the retries are spent, in the card's words.
    const dropped = (error) =>
      error instanceof TypeError ? new Error("The connection to Galaxy kept dropping, so the upload stopped. Try again.") : error;
    const expired = () => new Error("Galaxy no longer has this upload; it may have expired. Upload the file again.");
    let offset = 0;
    let furthest = 0; // the most Galaxy has said it holds
    let retries = 0;
    while (offset < file.size) {
      const end = Math.min(file.size, offset + chunk);
      try {
        const response = await send("PATCH", { "Upload-Offset": String(offset), "Content-Type": "application/offset+octet-stream" }, file.slice(offset, end));
        if (response.status === 404 || response.status === 410) throw Object.assign(expired(), { final: true });
        if (response.status !== 204) {
          // Worth a resume: 409, an offset Galaxy disagrees with; 423, tusd still holding the upload
          // for a request whose connection dropped; a 5xx.
          const retriable = response.status === 409 || response.status === 423 || response.status >= 500;
          throw Object.assign(new Error("Galaxy refused the file (HTTP " + response.status + ")."), { final: !retriable });
        }
        // A host may hide the header from the frame; Galaxy then holds the whole chunk.
        const reported = response.headers.get("Upload-Offset");
        const next = reported === null ? end : Number(reported);
        if (!(next > offset && next <= end)) throw Object.assign(new Error("Galaxy did not take the file."), { final: true });
        offset = next;
      } catch (error) {
        if (error.final) throw error;
        if (++retries > 3) throw dropped(error);
        await pause(retries);
        // Ask Galaxy what it holds. The probe reached Galaxy, so no answer is a dropped connection
        // too: the next try, or its failure, says more.
        const { head, failed } = await send("HEAD").then((head) => ({ head }), (failed) => ({ failed }));
        if (failed) continue;
        // Still locked, or Galaxy in trouble: try again, after the next pause if that fails too.
        if (head.status === 423 || head.status >= 500) continue;
        if (head.status === 404 || head.status === 410) throw expired();
        const held = Number(head.headers.get("Upload-Offset") ?? NaN);
        if (!head.ok || !Number.isSafeInteger(held) || held < 0 || held > file.size) throw dropped(error);
        offset = held;
      }
      // Retries start over only past the furthest Galaxy has taken, so a rollback cannot loop.
      if (offset > furthest) {
        furthest = offset;
        retries = 0;
      }
      sending.sent = offset;
      render();
    }
  }

  /** The history again from its first row, so the new dataset shows; the card keeps its title. */
  async function refresh() {
    const run = views;
    const asked = place();
    // A result shown meanwhile, or a move, replaced the list this was asked for or left none;
    // then neither its answer nor its failure is the card's any more.
    const stale = () => run !== views || asked !== place() || !view;
    let result;
    try {
      result = await request("tools/call", { name: PAGE_TOOL, arguments: { ...kept, limit: FETCH, offset: 0 } });
    } catch (error) {
      if (stale()) return;
      throw error;
    }
    if (stale()) return;
    const page = read(envelope(result), kept);
    view = { ...view, items: page.items, total: page.total, nextOffset: page.nextOffset };
    shown = Math.min(Math.max(shown, STEP), view.items.length);
    opened = null;
    failure = null;
  }

  function uploadNote() {
    if (sending) {
      const percent = sending.size ? Math.floor((sending.sent / sending.size) * 100) : 100;
      return el("p", { className: "status upload", aria: { live: "polite" } }, "Uploading " + sending.name + ": " + percent + "%");
    }
    return uploaded?.place === place() ? el("p", { className: uploaded.failed ? "error" : "status upload", aria: { live: "polite" } }, uploaded.text) : null;
  }

  async function toggleFullscreen() {
    try {
      const result = await request("ui/request-display-mode", { mode: displayMode === "fullscreen" ? "inline" : "fullscreen" });
      if (result?.mode) displayMode = result.mode;
    } catch {
      // The host keeps its current mode; nothing to undo.
    }
    render();
  }

  function render() {
    const header = el("header", {},
      el("div", { className: "brand" },
        mark(),
        el("div", { className: "heading" },
          el("span", { className: "title" }, view?.title || TITLE),
          origin ? el("span", { className: "origin" }, origin) : null,
        ),
      ),
      el("div", { className: "header-actions" },
        canUpload()
          ? el("button", { type: "button", className: "link", disabled: Boolean(sending) || loading, onclick: () => {
            picking = place();
            picker.click();
          } }, "Upload file")
          : null,
        UPLOADS ? picker : null,
        displayModes.includes("fullscreen")
          ? el("button", { type: "button", className: "link", onclick: toggleFullscreen }, displayMode === "fullscreen" ? "Exit full screen" : "Full screen")
          : null,
        el("button", { type: "button", className: "link", aria: { expanded: String(!collapsed) }, onclick: () => { collapsed = !collapsed; render(); } }, collapsed ? "Expand" : "Collapse"),
      ),
    );
    // What is shown, and how much of it: kept when the card is collapsed.
    const status = el("p", { className: "status" },
      view ? [view.scope, counts()].filter(Boolean).join(" \\u00b7 ") : failure ? "Could not load" : "Waiting for Galaxy\\u2026");
    const note = uploadNote();
    if (collapsed) return root.replaceChildren(header, status, ...[note].filter(Boolean));
    root.replaceChildren(header, status, ...[note, ...(opened === null ? list() : detail())].filter(Boolean));
  }

  function list() {
    if (!view) {
      if (!failure) return [];
      const retry = OPEN_TOOL && canCallTools;
      return [
        el("p", { className: "error" }, failure),
        retry ? el("div", { className: "actions" }, el("button", { type: "button", className: "link", disabled: loading, onclick: reopen }, loading ? "Loading\\u2026" : "Retry")) : null,
      ];
    }
    const rows = view.items.slice(0, shown).map((item, index) => {
      const row = rowOf(item);
      const meta = row.meta.filter(Boolean).join(" \\u00b7 ");
      const content = [
        row.kind ? el("span", { className: "kind", aria: { hidden: "true" } }, row.kind) : null,
        el("span", { className: "name" }, numbered(row), row.name, meta ? el("span", { className: "meta" }, meta) : null),
        el("span", { className: "side" },
          row.state ? el("span", { className: "state " + row.state }, row.state) : null,
          ...(row.side || []).filter(Boolean).map((line) => el("span", {}, line)),
        ),
      ];
      return el("li", {}, row.detail
        ? el("button", { type: "button", className: "row", onclick: () => { opened = index; render(); } }, ...content)
        : el("div", { className: "row" }, ...content));
    });
    const more = shown < view.items.length || (PAGE_TOOL && view.nextOffset !== null && canCallTools);
    const actions = [
      shown > STEP ? el("button", { type: "button", className: "link", onclick: () => { shown = Math.max(STEP, shown - STEP); render(); } }, "Show less") : null,
      // Paging waits for an upload, whose refresh replaces the rows a page would add to.
      more || failure ? el("button", { type: "button", className: "link", disabled: loading || Boolean(sending), onclick: showMore }, loading ? "Loading\\u2026" : failure ? "Retry" : "Show more") : null,
    ].filter(Boolean);
    return [
      view.caption ? el("p", { className: "note" }, el("b", {}, "Assistant note"), view.caption) : null,
      rows.length ? el("ul", {}, ...rows) : el("p", { className: "message" }, EMPTY),
      failure ? el("p", { className: "error" }, failure) : null,
      actions.length ? el("div", { className: "actions paging" }, ...actions) : null,
    ];
  }

  /** An item's number in its history, before its name, as Galaxy lists it. */
  function numbered(row) {
    return typeof row.number === "number" ? el("span", { className: "hid" }, row.number + ":") : null;
  }

  function detail() {
    const row = rowOf(view.items[opened]);
    return [
      el("div", { className: "actions" }, el("button", { type: "button", className: "link", onclick: () => { opened = null; render(); } }, "Back")),
      el("b", { className: "opened" }, numbered(row), row.name),
      el("dl", {}, ...row.detail.filter(([, value]) => value !== "" && value !== undefined && value !== null).flatMap(([label, value]) => [el("dt", {}, label), el("dd", {}, String(value))])),
    ];
  }

  function applyHost(context) {
    if (!context) return;
    if (Array.isArray(context.availableDisplayModes)) displayModes = context.availableDisplayModes;
    if (context.displayMode) displayMode = context.displayMode;
    if (context.theme === "light" || context.theme === "dark") document.documentElement.style.colorScheme = context.theme;
  }

  render();
  request("ui/initialize", {
    appInfo: { name: TITLE, version: "1" },
    appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] },
    protocolVersion: "2026-01-26",
  }).then((result) => {
    canCallTools = Boolean(result?.hostCapabilities?.serverTools);
    applyHost(result?.hostContext);
    render();
    probe();
    post({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });
    // Sizes are reported once the host has the card, starting now; collapsing shrinks it.
    new ResizeObserver(() => {
      post({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: Math.ceil(document.documentElement.getBoundingClientRect().height) } });
    }).observe(document.documentElement);
  }, (error) => {
    failure = error.message;
    render();
  });
</script>
</body>
</html>
`;
}

/**
 * Serve a card's page. A tool shows it by naming its URI in `_meta.ui.resourceUri`. With
 * `uploadTo`, the Galaxy origins a card that takes uploads may send a file to, the card offers its
 * Upload file button and its frame is allowed to connect to those origins and nowhere else.
 */
export function registerCard(
  server: McpServer,
  name: string,
  card: CardSpec,
  galaxy?: string | Record<string, string>,
  uploadTo?: string[],
): void {
  const uploads = card.upload === true && uploadTo !== undefined;
  const html = cardPage(card, galaxy, uploads);
  const meta = { ui: { prefersBorder: false, ...(uploads && { csp: { connectDomains: uploadTo } }) } };
  server.registerResource(name, card.uri, { title: card.title, mimeType: MIME_TYPE, _meta: meta }, (uri) => ({
    contents: [{ uri: uri.href, mimeType: MIME_TYPE, text: html, _meta: meta }],
  }));
}
