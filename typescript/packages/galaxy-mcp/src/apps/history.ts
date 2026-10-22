/** The card `show_history` opens: one history's datasets and collections, paged through `get_history_contents`. */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { pagedListPage, registerCard, type PagedListCard } from "./paged-list.js";

export const HISTORY_APP_URI = "ui://galaxy/history.html";

const card: PagedListCard = {
  uri: HISTORY_APP_URI,
  title: "Galaxy history",
  pageTool: "get_history_contents",
  keep: ["history_id", "deleted", "visible", "order"],
  items: "(page) => page.data?.contents",
  row: `(item) => ({
    name: (item.hid !== undefined ? item.hid + ": " : "") + (item.name || "Unnamed"),
    meta: [
      item.history_content_type === "dataset_collection"
        ? (item.collection_type || "collection") + (typeof item.element_count === "number" ? ", " + item.element_count + " elements" : "")
        : item.extension,
      item.state && item.state !== "ok" ? item.state : "",
      item.deleted ? "deleted" : "",
      item.visible === false ? "hidden" : "",
    ],
  })`,
  empty: "This history is empty.",
};

export const historyAppHtml = pagedListPage(card);

export function registerHistoryApp(server: McpServer): void {
  registerCard(server, "galaxy-history", card);
}
