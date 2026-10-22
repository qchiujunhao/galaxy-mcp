/** The card `show_histories` opens: the user's histories, paged through `get_histories`. */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { pagedListPage, registerCard, type PagedListCard } from "./paged-list.js";

export const HISTORIES_APP_URI = "ui://galaxy/histories.html";

const card: PagedListCard = {
  uri: HISTORIES_APP_URI,
  title: "Galaxy histories",
  pageTool: "get_histories",
  keep: ["name"],
  items: "(page) => page.data",
  row: `(history) => ({
    name: history.name || "Unnamed history",
    meta: [
      typeof history.count === "number" ? history.count + (history.count === 1 ? " item" : " items") : "",
      galaxyTime(history.update_time) && "updated " + galaxyTime(history.update_time),
    ],
  })`,
  empty: "No histories yet.",
};

export const historiesAppHtml = pagedListPage(card);

export function registerHistoriesApp(server: McpServer): void {
  registerCard(server, "galaxy-histories", card);
}
