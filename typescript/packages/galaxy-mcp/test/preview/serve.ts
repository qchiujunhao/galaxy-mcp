/**
 * `pnpm cards:preview`: serves the cards on this machine, framed by the stand-in host and fed the
 * sample results, at http://127.0.0.1:5179 (or PORT). Each page is built when it is asked for, and
 * the script restarts when a source file changes, so a reload shows the cards as the code has them.
 *
 * Chrome keeps a sandboxed frame (origin `null`) from fetching loopback, so the framed history card
 * never shows Upload file here. To see it, open /card/history at top level and play the host from
 * the console: answer ui/initialize with tool capabilities, send the opening show_history input and
 * its result from /call, and relay the card's tools/call requests to /call. Load the page from
 * localhost to keep the no-CORS route cross-origin.
 */
import { createServer } from "node:http";
import { cardPage } from "../../src/apps/card-page";
import { datasetsCard, historiesCard, historyCard } from "../../src/apps/cards";
import { toolResult } from "../../src/server";
import { hostPage } from "./host";
import { answer, openings, UPLOAD_PATH, uploads } from "./sample";

const cards = {
  histories: { card: historiesCard, label: "show_histories" },
  history: { card: historyCard, label: "show_history" },
  "history-no-cors": { card: historyCard, label: "show_history, on a Galaxy without CORS" },
  datasets: { card: datasetsCard, label: "show_datasets" },
};

const port = Number(process.env.PORT ?? 5179);

createServer(async (request, response) => {
  const send = (status: number, type: string, body: string) => {
    response.writeHead(status, { "content-type": type, "cache-control": "no-store" });
    response.end(body);
  };
  const path = new URL(request.url ?? "/", "http://preview").pathname;
  const shown = path.startsWith("/card/") ? cards[path.slice("/card/".length) as keyof typeof cards] : undefined;
  if (request.method === "GET" && path === "/") {
    send(200, "text/html; charset=utf-8", hostPage(Object.entries(cards).map(([name, { label }]) => ({ name, label, ...openings[name]! }))));
  } else if (request.method === "GET" && shown) {
    // The history card offers Upload file, as on a server that lists the client upload.
    send(200, "text/html; charset=utf-8", cardPage(shown.card, "usegalaxy.example", true));
  } else if (path.startsWith(UPLOAD_PATH) || path.startsWith(`/no-cors${UPLOAD_PATH}`)) {
    // Galaxy's tus endpoint, as the card's frame (a sandboxed, opaque origin) reaches it: answering
    // cross-origin requests as tusd in front of Galaxy does, exposing the tus headers on every
    // answer but a preflight's. Under /no-cors it answers as Galaxy's own does, which the frame
    // cannot read, so no button shows.
    const preflight = request.method === "OPTIONS";
    const cors = path.startsWith("/no-cors")
      ? {}
      : preflight
        ? {
            "access-control-allow-origin": "*",
            "access-control-allow-methods": "POST, HEAD, PATCH, OPTIONS",
            "access-control-allow-headers": "tus-resumable, upload-offset, content-type",
          }
        : {
            "access-control-allow-origin": "*",
            "access-control-expose-headers": "tus-resumable, tus-version, upload-offset, upload-length, location",
          };
    const upload = uploads.get(path.slice(path.indexOf(UPLOAD_PATH) + UPLOAD_PATH.length));
    if (request.method === "PATCH" && upload) for await (const chunk of request) upload.received += (chunk as Buffer).length;
    const status = preflight ? 200 : !upload ? 404 : request.method === "PATCH" ? 204 : 200;
    const tus = { "tus-resumable": "1.0.0", ...(preflight && { "tus-version": "1.0.0" }) };
    response.writeHead(status, { ...cors, ...tus, ...(upload && { "upload-offset": String(upload.received) }) });
    response.end();
  } else if (request.method === "POST" && path === "/call") {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { name, arguments: args } = JSON.parse(body) as { name: string; arguments?: Record<string, unknown> };
    send(200, "application/json", JSON.stringify(toolResult(name, answer(name, args ?? {}, `http://127.0.0.1:${port}`))));
  } else {
    send(404, "text/plain", "Not found");
  }
}).listen(port, "127.0.0.1", () => console.log(`Cards preview: http://127.0.0.1:${port}`));
