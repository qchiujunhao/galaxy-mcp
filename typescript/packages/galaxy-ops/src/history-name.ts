/**
 * A history's name, by its id, and whether the user can upload into it.
 *
 * Not an operation: nothing registers it as a tool, so the shared surface and its parity with
 * the Python server are unchanged. It is what galaxy-mcp's optional `show_history` card is
 * titled with, which the contents read does not carry. `get_history_details` has the name too,
 * but it also lists the whole history to count it.
 */
import type { GalaxyContext } from "./context";
import { httpError } from "./errors";

export async function getHistoryName(historyId: string, ctx: GalaxyContext): Promise<string | undefined> {
  return (await getHistoryHeading(historyId, ctx)).name;
}

/** What the show_history card heads a history with: its name, and whether the user can upload into it. */
export interface HistoryHeading {
  name?: string;
  /**
   * Whether an upload into it would be accepted: the user's own history, neither deleted, purged
   * nor archived. Asked only when `uploads` is set, since it costs a read of the current user.
   */
  uploadable: boolean;
}

export async function getHistoryHeading(
  historyId: string,
  ctx: GalaxyContext,
  { uploads = false }: { uploads?: boolean } = {},
): Promise<HistoryHeading> {
  const [history, me] = await Promise.all([
    readHistory(historyId, ctx),
    uploads ? currentUserId(ctx).catch(() => undefined) : undefined,
  ]);
  const name = history.name;
  return {
    ...(typeof name === "string" && name !== "" && { name }),
    uploadable:
      me !== undefined &&
      history.user_id === me &&
      history.deleted !== true &&
      history.purged !== true &&
      history.archived !== true,
  };
}

type HistoryRecord = { name?: unknown; user_id?: unknown; deleted?: unknown; purged?: unknown; archived?: unknown };

async function readHistory(historyId: string, ctx: GalaxyContext): Promise<HistoryRecord> {
  const { data, error, response } = await ctx.client.GET("/api/histories/{history_id}", {
    params: { path: { history_id: historyId } },
  });
  if (error || !data) throw httpError(response, error);
  return data as HistoryRecord;
}

async function currentUserId(ctx: GalaxyContext): Promise<string | undefined> {
  const { data, error, response } = await ctx.client.GET("/api/users/{user_id}", {
    params: { path: { user_id: "current" } },
  });
  if (error || !data) throw httpError(response, error);
  const id = (data as { id?: unknown }).id;
  return typeof id === "string" ? id : undefined;
}
