/**
 * Pure helpers for diagnosing and scaffolding Galaxy tool inputs.
 *
 * No network, no Galaxy client, no global state. Templates use the nested
 * input format required by POST /api/jobs with strict validation.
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
  if (ptype === "data") {
    const ref = { src: "hda", id: "<dataset_id>" };
    return p["multiple"] === true ? [ref] : ref;
  }
  if (ptype === "data_collection") return { src: "hdca", id: "<collection_id>" };
  const value = p["value"] ?? p["default"];
  if (p["optional"] === true && p["value"] === null) return null;
  if (ptype === "integer" || ptype === "float") {
    const min = numericValue(p["min"]) ?? -Infinity;
    const max = numericValue(p["max"]) ?? Infinity;
    const declared = numericValue(value);
    const valid = (n: number) => n >= min && n <= max && (ptype !== "integer" || Number.isInteger(n));
    if (declared !== undefined && valid(declared)) return declared;
    const fallback = Math.max(min, Math.min(max, 0));
    return Number.isFinite(fallback) && valid(fallback) ? fallback : "<value>";
  }
  if (value !== undefined) return value;
  if (ptype === "select") {
    const options = (p["options"] as unknown[][] | undefined) ?? [];
    const selected = options.filter((o) => Array.isArray(o) && o[2] === true).map((o) => o[1]);
    if (p["multiple"] === true) return selected;
    if (selected.length) return selected[0];
    const choices = optionValues(p);
    return choices.length > 0 ? choices[0] : "<choice>";
  }
  if (ptype === "boolean") return false;
  return "<value>";
}

function numericValue(value: unknown): number | undefined {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function fillParam(p: Record<string, unknown>): unknown {
  const ptype = p["type"] as string | undefined;

  if (ptype === "repeat") {
    const children = (p["inputs"] as Record<string, unknown>[] | undefined) ?? [];
    const count = Math.min(numericValue(p["max"]) ?? Infinity,
      Math.max(numericValue(p["min"]) ?? 0, numericValue(p["default"]) ?? 1));
    return Array.from({ length: count }, () => buildInputTemplate(children));
  } else if (ptype === "section") {
    const children = (p["inputs"] as Record<string, unknown>[] | undefined) ?? [];
    return buildInputTemplate(children);
  } else if (ptype === "conditional") {
    const tp = (p["test_param"] as Record<string, unknown> | undefined) ?? {};
    const tpName = tp["name"] as string | undefined;
    const cases = (p["cases"] as Record<string, unknown>[] | undefined) ?? [];
    const selected = placeholder(tp);
    const trueValue = tp["truevalue"] ?? "true";
    const falseValue = tp["falsevalue"] ?? "false";
    const caseValue = tp["type"] === "boolean" ? (selected === true ? trueValue : falseValue) : selected;
    const active = cases.find((c) => String(c["value"]) === String(caseValue)) ?? cases[0];
    let selector = active?.["value"] ?? selected;
    if (tp["type"] === "boolean") selector = active ? String(active["value"]) === String(trueValue) : selected;
    return {
      ...buildInputTemplate((active?.["inputs"] as unknown[]) ?? []),
      ...(tpName ? { [tpName]: selector } : {}),
    };
  }
  return placeholder(p);
}

/**
 * Build a ready-to-fill nested `inputs` skeleton from a tool's `inputs` array.
 *
 * Data params retain placeholders. Scalars use declared defaults where present;
 * conditionals select the matching branch, repeats are arrays, sections objects.
 */
export function buildInputTemplate(inputs: unknown[]): Record<string, unknown> {
  return Object.fromEntries(inputs
    .filter((p): p is Record<string, unknown> => p != null && typeof p === "object" && "name" in p && typeof p.name === "string")
    .map((p) => [p["name"], fillParam(p)]));
}

function summarizeParam(p: Record<string, unknown>): Record<string, unknown> {
  const ptype = (p["type"] as string | undefined) ?? (p["model_class"] as string | undefined);
  const out: Record<string, unknown> = { name: p["name"], type: ptype };
  if (p["optional"] != null) out["optional"] = p["optional"];
  for (const key of ["label", "value", "default", "min", "max", "multiple", "truevalue", "falsevalue"]) {
    if (p[key] !== undefined) out[key] = p[key];
  }

  if (ptype === "repeat") {
    out["repeat_key_hint"] = `${p["name"]}[0].<param>`;
    const children = (p["inputs"] as Record<string, unknown>[] | undefined) ?? [];
    out["children"] = children.map(summarizeParam);
  } else if (ptype === "section") {
    out["section_key_hint"] = `${p["name"]}.<param>`;
    const children = (p["inputs"] as Record<string, unknown>[] | undefined) ?? [];
    out["children"] = children.map(summarizeParam);
  } else if (ptype === "conditional") {
    const tp = (p["test_param"] as Record<string, unknown> | undefined) ?? {};
    const selector: Record<string, unknown> = {
      ...summarizeParam(tp),
      choices: optionValues(tp),
      key_hint: `${p["name"]}.${tp["name"]}`,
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
 * Preserves nesting, declared defaults and numeric bounds without the full
 * Galaxy schema noise. Key hints describe object/array paths, not literal keys.
 */
export function summarizeToolInputs(inputs: unknown[]): unknown[] {
  return inputs
    .filter((p): p is Record<string, unknown> => p != null && typeof p === "object")
    .map(summarizeParam);
}
