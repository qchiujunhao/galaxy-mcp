import type { GalaxyContext } from "./context";
import type { DatatypesMapping } from "./workflow-inputs";

// Galaxy's datatype classes (port of Python _get_datatypes_mapping), in a module of its own so
// a read can ask for them without importing an op and registering it.
// No module-level memo: correctness doesn't require caching, and caching adds
// complexity + test surface. Callers that care about latency can add it later.

/**
 * Fetch the datatypes class mapping from GET /api/datatypes/types_and_mapping.
 * Returns the inner `datatypes_mapping` object: `{ ext_to_class_name, class_to_classes }`.
 * This path is in the typed bindings, so we use ctx.client.GET.
 */
export async function getDatatypesMapping(ctx: GalaxyContext): Promise<DatatypesMapping> {
  const { data, error } = await ctx.client.GET("/api/datatypes/types_and_mapping", {
    params: { query: { upload_only: false } },
  });
  const empty: DatatypesMapping = { ext_to_class_name: {}, class_to_classes: {} };
  if (error || !data) return empty;
  // The typed response is DatatypesCombinedMap; we want the inner datatypes_mapping.
  const combined = data as { datatypes_mapping?: DatatypesMapping };
  return combined.datatypes_mapping ?? empty;
}
