/**
 * Pure helpers for diagnosing and scaffolding Galaxy tool inputs.
 *
 * No network, no Galaxy client, no global state. Faithful port of
 * python/src/galaxy_mcp/tool_inputs.py -- the Python is
 * authoritative for key formats and placeholder literals.
 */

const MAX_OPTIONS = 25;

/** Galaxy options are [label, value, selected] triples. Extract just the value. */
function optionValues(p: Record<string, unknown>): unknown[] {
  const options = (p["options"] as unknown[] | null | undefined) ?? [];
  return (options as unknown[]).slice(0, MAX_OPTIONS).map((o) =>
    Array.isArray(o) && o.length > 1 ? o[1] : o,
  );
}

function optionsTruncated(p: Record<string, unknown>): boolean {
  const options = (p["options"] as unknown[] | null | undefined) ?? [];
  return options.length > MAX_OPTIONS;
}

function placeholder(p: Record<string, unknown>): unknown {
  const ptype = p["type"] as string | undefined;
  if (ptype === "data") return { src: "hda", id: "<dataset_id>" };
  if (ptype === "data_collection") return { src: "hdca", id: "<collection_id>" };
  if (ptype === "select") {
    const choices = optionValues(p);
    return choices.length > 0 ? choices[0] : "<choice>";
  }
  if (ptype === "boolean") return false;
  if (ptype === "integer") return 0;
  if (ptype === "float") return 0;
  return "<value>";
}

function fillParam(p: Record<string, unknown>, prefix: string, out: Record<string, unknown>): void {
  const name = p["name"] as string | undefined;
  if (name == null) return;
  const key = `${prefix}${name}`;
  const ptype = p["type"] as string | undefined;

  if (ptype === "repeat") {
    const children = (p["inputs"] as Record<string, unknown>[] | undefined) ?? [];
    for (const child of children) fillParam(child, `${key}_0|`, out);
  } else if (ptype === "section") {
    const children = (p["inputs"] as Record<string, unknown>[] | undefined) ?? [];
    for (const child of children) fillParam(child, `${key}|`, out);
  } else if (ptype === "conditional") {
    const tp = (p["test_param"] as Record<string, unknown> | undefined) ?? {};
    const tpName = tp["name"] as string | undefined;
    const cases = (p["cases"] as Record<string, unknown>[] | undefined) ?? [];
    const first = cases[0] ?? null;
    const selValue = first != null ? (first["value"] as unknown) : "<choice>";
    if (tpName) out[`${key}|${tpName}`] = selValue;
    if (first) {
      const firstInputs = (first["inputs"] as Record<string, unknown>[] | undefined) ?? [];
      for (const child of firstInputs) fillParam(child, `${key}|`, out);
    }
  } else {
    out[key] = placeholder(p);
  }
}

/**
 * Build a ready-to-fill flattened `inputs` skeleton from a tool's `inputs` array.
 *
 * Data params -> `{"src": "hda", "id": "<dataset_id>"}`, selects -> first choice,
 * conditionals -> first-case selector + that branch's params, repeats -> one
 * `name_0|...` instance, sections -> `name|...`.
 */
export function buildInputTemplate(inputs: unknown[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const p of inputs) {
    if (p != null && typeof p === "object") {
      fillParam(p as Record<string, unknown>, "", out);
    }
  }
  return out;
}

function summarizeParam(p: Record<string, unknown>): Record<string, unknown> {
  const ptype = (p["type"] as string | undefined) ?? (p["model_class"] as string | undefined);
  const out: Record<string, unknown> = { name: p["name"], type: ptype };
  if (p["optional"] != null) out["optional"] = p["optional"];

  if (ptype === "repeat") {
    out["repeat_key_hint"] = `${p["name"]}_0|<param>`;
    const children = (p["inputs"] as Record<string, unknown>[] | undefined) ?? [];
    out["children"] = children.map(summarizeParam);
  } else if (ptype === "section") {
    out["section_key_hint"] = `${p["name"]}|<param>`;
    const children = (p["inputs"] as Record<string, unknown>[] | undefined) ?? [];
    out["children"] = children.map(summarizeParam);
  } else if (ptype === "conditional") {
    const tp = (p["test_param"] as Record<string, unknown> | undefined) ?? {};
    const selector: Record<string, unknown> = {
      name: tp["name"],
      type: tp["type"],
      choices: optionValues(tp),
      key_hint: `${p["name"]}|${tp["name"]}`,
    };
    if (optionsTruncated(tp)) selector["choices_truncated"] = true;
    out["selector"] = selector;
    const cases = (p["cases"] as Record<string, unknown>[] | undefined) ?? [];
    out["cases"] = cases.map((c) => ({
      when: c["value"],
      params: ((c["inputs"] as Record<string, unknown>[] | undefined) ?? []).map(summarizeParam),
    }));
  } else if (ptype === "select") {
    out["choices"] = optionValues(p);
    if (optionsTruncated(p)) out["choices_truncated"] = true;
  }

  return out;
}

/**
 * Compact a tool's io_details `inputs` array into a model-friendly parameter list.
 *
 * Preserves the nesting that matters for building flattened input keys
 * (repeats -> `name_0|param`, conditionals -> `name|selector`, sections ->
 * `name|param`) without the full Galaxy schema noise.
 */
export function summarizeToolInputs(inputs: unknown[]): unknown[] {
  return inputs
    .filter((p): p is Record<string, unknown> => p != null && typeof p === "object")
    .map(summarizeParam);
}

type Param = Record<string, unknown>;

const isParam = (value: unknown): value is Param =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const REPEAT_WILDCARD = "_#";

/**
 * Collect every parameter under its flattened key, a repeat instance as `name_#`.
 *
 * Reads both shapes a definition arrives in: io_details ("inputs", "test_param", "cases")
 * and a user-defined tool's representation ("parameters", "test_parameter", "whens").
 */
function walkParams(params: unknown, prefix: string, out: Set<string>): void {
  if (!Array.isArray(params)) return;
  const children = (p: Param): unknown => (Array.isArray(p["inputs"]) ? p["inputs"] : p["parameters"]);
  for (const p of params) {
    if (!isParam(p) || typeof p["name"] !== "string" || p["name"] === "") continue;
    const key = `${prefix}${p["name"]}`;
    if (p["type"] === "repeat") walkParams(children(p), `${key}${REPEAT_WILDCARD}|`, out);
    else if (p["type"] === "section") walkParams(children(p), `${key}|`, out);
    else if (p["type"] === "conditional") {
      const selector = isParam(p["test_param"]) ? p["test_param"] : p["test_parameter"];
      if (isParam(selector) && typeof selector["name"] === "string" && selector["name"] !== "") {
        out.add(`${key}|${selector["name"]}`);
      }
      // Every case, not only the selected one: which case runs is not a naming question.
      const cases = Array.isArray(p["cases"]) ? p["cases"] : p["whens"];
      if (Array.isArray(cases)) {
        for (const c of cases) if (isParam(c)) walkParams(children(c), `${key}|`, out);
      }
    } else out.add(key);
  }
}

function indexToolParams(schema: Param): Set<string> {
  const out = new Set<string>();
  walkParams(schema["inputs"], "", out);
  return out;
}

/**
 * Whether a supplied key names a parameter, with a repeat's instances generalized.
 *
 * A segment is generalized only where the schema has a repeat there: a section may be
 * declared `region_1` as legitimately as an instance of a repeat `region` is written so.
 * And only for an index the way Galaxy writes it: it never looks up `region_01`.
 */
function namesAParam(key: string, index: Set<string>, paths: Set<string>): boolean {
  let resolved = [""];
  for (const segment of key.split("|")) {
    const wildcard = segment.replace(/^(.+)_(?:0|[1-9][0-9]*)$/, `$1${REPEAT_WILDCARD}`);
    const forms = wildcard === segment ? [segment] : [segment, wildcard];
    resolved = resolved
      .flatMap((prefix) => forms.map((form) => (prefix ? `${prefix}|${form}` : form)))
      .filter((candidate) => paths.has(candidate));
  }
  return resolved.some((candidate) => index.has(candidate));
}

/** Keys Galaxy reads itself, outside the tool's own parameter list. */
const GALAXY_MANAGED_INPUT_KEYS = new Set([
  "dbkey",
  "chromInfo",
  "use_cached_job",
  "send_email_notification",
  "send_notification",
  "rerun_remap_job_id",
]);

/** A segment starting with `__` is Galaxy's own: `__job_resource|...`, `<input>|__identifier__`. */
const isGalaxyManagedKey = (key: string): boolean =>
  GALAXY_MANAGED_INPUT_KEYS.has(key) || key.split("|").some((segment) => segment.startsWith("__"));

/** Data source tools hand their whole request on as it is, so any key can mean something to one. */
const PASS_THROUGH_TOOL_CLASSES = new Set<unknown>(["DataSourceTool", "AsyncDataSourceTool"]);

/** Whether a key outside this tool's parameter list is certain to be dropped. */
function readsOnlyItsParameters(schema: Param): boolean {
  const params = schema["inputs"];
  // An upload_dataset group takes keys that io_details does not list.
  return (
    Array.isArray(params) &&
    !PASS_THROUGH_TOOL_CLASSES.has(schema["model_class"]) &&
    !params.some((p) => isParam(p) && p["type"] === "upload_dataset")
  );
}

/** Every input key of a tool in form order, with a repeat shown as its first instance. */
export function knownInputKeys(schema: Record<string, unknown>): string[] {
  return [...indexToolParams(schema)].map((key) => key.replaceAll(`${REPEAT_WILDCARD}|`, "_0|"));
}

/** The parameters of the section, conditional or repeat a key names, if it names one. */
function keysInside(key: string, known: string[]): string[] {
  const firstInstance = key.replace(/_\d+(?=\||$)/g, "_0");
  const groups = [`${key}|`, `${firstInstance}|`, `${firstInstance}_0|`];
  return known.filter((k) => groups.some((group) => k.startsWith(group)));
}

const quoted = (keys: string[], limit: number): string => {
  const shown = keys
    .slice(0, limit)
    .map((key) => `'${key}'`)
    .join(", ");
  return keys.length > limit ? `${shown} and ${keys.length - limit} more` : shown;
};

/** Why a key names no parameter, and which key was most likely meant. */
function unknownKeyReason(key: string, known: string[]): string {
  const inside = keysInside(key, known);
  if (inside.length > 0) {
    return (
      "is a group of parameters, and Galaxy ignores a value given to the group itself; " +
      `set ${quoted(inside, 5)}`
    );
  }
  const firstInstance = key.replace(/_[0-9]+(?=\|)/g, "_0");
  if (known.includes(firstInstance)) {
    return (
      "is not a parameter of this tool; number repeat instances 0, 1, 2 and so on, " +
      `as in '${firstInstance}'`
    );
  }
  const leaf = (k: string): string => k.slice(k.lastIndexOf("|") + 1);
  const sameName = known.filter((k) => leaf(k) === leaf(key));
  return sameName.length > 0
    ? `is not a parameter of this tool; did you mean ${quoted(sameName, 5)}?`
    : "is not a parameter of this tool";
}

const isEmpty = (value: unknown): boolean =>
  value === null ||
  value === "" ||
  (Array.isArray(value) ? value.length === 0 : typeof value === "object" && Object.keys(value).length === 0);

/**
 * The supplied keys that name no parameter of the tool, each with the reason.
 *
 * Galaxy's POST /api/tools looks up the keys it expects and takes the default for every one
 * it does not find, so a misspelled name, a nested parameter without its section, or a section
 * given as one nested object runs the tool with defaults and reports success. Only the name is
 * checked, never the value.
 */
export function unknownInputKeys(
  schema: Record<string, unknown>,
  inputs: Record<string, unknown>,
): { param: string; reason: string }[] {
  if (!readsOnlyItsParameters(schema)) return [];
  const index = indexToolParams(schema);
  const paths = new Set<string>();
  for (const key of index) {
    const segments = key.split("|");
    segments.forEach((_, i) => paths.add(segments.slice(0, i + 1).join("|")));
  }
  const known = knownInputKeys(schema);
  return Object.entries(inputs)
    .filter(
      ([key, value]) =>
        !namesAParam(key, index, paths) &&
        !isGalaxyManagedKey(key) &&
        // An empty group ({"queries": []}) sets no value that Galaxy could lose.
        !(isEmpty(value) && keysInside(key, known).length > 0),
    )
    .map(([key]) => ({ param: key, reason: unknownKeyReason(key, known) }));
}

const MAX_KEYS_LISTED = 40;

/** The refusal for keys that name no parameter, worded as the other server words it. */
export function formatUnknownInputs(
  toolId: string,
  schema: Record<string, unknown>,
  unknown: { param: string; reason: string }[],
  shapeHint: string,
): string {
  return [
    `Tool inputs failed validation; not submitting to '${toolId}':`,
    ...unknown.map(({ param, reason }) => `  - ${param}: ${reason}`),
    "",
    `Parameters of this tool: ${quoted(knownInputKeys(schema), MAX_KEYS_LISTED) || "none"}`,
    "",
    `${shapeHint}, then fix \`inputs\` and call the tool again.`,
  ].join("\n");
}
