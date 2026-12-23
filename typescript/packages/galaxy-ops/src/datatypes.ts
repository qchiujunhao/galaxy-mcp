import type { GalaxyClient } from "./client";
import type { GalaxyContext } from "./context";
import type { DatatypesMapping } from "./workflow-inputs";

// Galaxy's datatype classes (port of Python _get_datatypes_mapping), in a module of its own so
// a read can ask for them without importing an op and registering it.

/**
 * One fetch per client, since the classes are Galaxy's and the same for every call. Keyed by
 * the client rather than the context, because each call runs on a copy of its context. A fetch
 * that fails is dropped, so the next call asks again.
 */
const mappings = new WeakMap<GalaxyClient, Promise<DatatypesMapping | null>>();

/**
 * Fetch the datatypes class mapping from GET /api/datatypes/types_and_mapping.
 * Returns the inner `datatypes_mapping` object: `{ ext_to_class_name, class_to_classes }`,
 * empty when Galaxy did not answer it.
 */
export async function getDatatypesMapping(ctx: GalaxyContext): Promise<DatatypesMapping> {
  const pending = mappings.get(ctx.client) ?? fetchMapping(ctx);
  mappings.set(ctx.client, pending);
  const forget = () => {
    if (mappings.get(ctx.client) === pending) mappings.delete(ctx.client);
  };
  const mapping = await pending.catch((error: unknown) => {
    forget();
    throw error;
  });
  if (mapping) return mapping;
  forget();
  return { ext_to_class_name: {}, class_to_classes: {} };
}

/** The mapping, or null when Galaxy refused the request. This path is in the typed bindings. */
async function fetchMapping(ctx: GalaxyContext): Promise<DatatypesMapping | null> {
  const { data, error } = await ctx.client.GET("/api/datatypes/types_and_mapping", {
    params: { query: { upload_only: false } },
  });
  if (error || !data) return null;
  // The typed response is DatatypesCombinedMap; we want the inner datatypes_mapping.
  const combined = data as { datatypes_mapping?: DatatypesMapping };
  return combined.datatypes_mapping ?? { ext_to_class_name: {}, class_to_classes: {} };
}
