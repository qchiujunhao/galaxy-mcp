import type { GalaxyContext } from "./context";
import { ToolRequestRejectedError } from "./errors";
import { extractErrMsg, fetchDetail, pollRequestState } from "./execute-tool-request";
import { legacyGet, legacyPost } from "./legacy";
import type { ToolSubmission } from "./operations/run-tool";

/**
 * run_tool through POST /api/jobs. Port of tool_request.py in the other server; change both.
 *
 * Galaxy's own web form builds the same nested inputs before it submits (buildNestedState in
 * client/src/components/Form/utilities.js), from the same io_details tree. Nothing here judges
 * an input: a key the tool does not have is passed on as it came, because Galaxy refuses it by
 * name.
 */
type Json = Record<string, unknown>;

interface Param {
  name?: string;
  min?: number | string | null;
  options?: [string, string, boolean][];
  type?: string;
  multiple?: boolean;
  value?: unknown;
  truevalue?: unknown;
  falsevalue?: unknown;
  inputs?: Param[];
  test_param?: Param;
  cases?: { value: unknown; inputs: Param[] }[];
}

/**
 * How long a run waits for Galaxy's jobs and outputs, and how often it asks. MCP clients
 * commonly give up on a call after 60 seconds, and one that does would submit again.
 */
const requestTimeoutMs = 25_000;
const requestPollMs = 500;

const adminJobFields = new Set([
  "command_line", "external_id", "handler", "job_runner_name", "user_email", "user_id",
]);

/** What POST /api/tools reads out of the inputs although it is no input of the tool. */
const galaxyManagedKey =
  /^(dbkey|chromInfo|use_cached_job|send_email_notification|send_notification|rerun_remap_job_id|__job_resource(\|.*)?)$/;

/**
 * Whether this Galaxy wants tools submitted through POST /api/jobs: the switch its own web
 * form reads. A server older than 26.1 does not name it, and one without Celery cannot run a
 * request; both keep POST /api/tools, as does one whose configuration cannot be read.
 */
export async function takesToolRequests(ctx: GalaxyContext): Promise<boolean> {
  const keys = ["enable_tool_requests", "enable_celery_tasks"];
  try {
    const said = await legacyGet<Json>(ctx, "/api/configuration", {
      params: { query: { keys: keys.join(",") } },
    });
    return keys.every((key) => said[key] === true);
  } catch {
    return false;
  }
}

/**
 * Submit a run through POST /api/jobs and answer as POST /api/tools does.
 *
 * Galaxy checks the inputs first and refuses a wrong name or type with a 400. The jobs are made
 * by a worker afterwards, so this waits for them, and throws ToolRequestRejectedError for a
 * request that fails there.
 *
 * From the moment Galaxy accepts the request the run is under way, so a slow or failed read
 * after that may not look like a failed run: a caller would submit it again. The reply then
 * holds what is known so far, with incomplete set.
 */
export async function submitToolRequest(
  ctx: GalaxyContext,
  payload: Json,
  version: unknown,
): Promise<ToolSubmission> {
  const { input_format: _legacy, ...run } = payload;
  const { tool_request_id: id } = await legacyPost<{ tool_request_id: string }>(ctx, "/api/jobs", {
    body: { ...run, tool_version: version, strict: true },
  });
  const reply: Reply = {
    tool_request_id: id,
    jobs: [],
    outputs: [],
    output_collections: [],
    implicit_collections: [],
  };
  const deadline = Date.now() + requestTimeoutMs;
  let request: ToolRequest;
  let state: string;
  try {
    const poll = { ...ctx.poll, intervalMs: requestPollMs, timeoutMs: requestTimeoutMs };
    state = await pollRequestState(id, { ...ctx, poll });
    request = (await fetchDetail(id, ctx)) as unknown as ToolRequest;
  } catch {
    // The run is under way whatever a read says.
    return { ...reply, incomplete: true };
  }

  const rejected = (reason: string) => new ToolRequestRejectedError(String(payload["tool_id"]), reason, id);
  if (state === "failed") throw rejected(extractErrMsg(request.state_message));
  if (request.jobs.length === 0 && request.implicit_collections.length === 0) {
    // Galaxy ends a request as submitted even when it could make none of its jobs.
    throw rejected("Galaxy made no job for it and gave no reason");
  }

  try {
    await addResults(ctx, reply, request, version, deadline);
  } catch {
    return { ...reply, incomplete: true };
  }
  return reply;
}

/** What to say about a run whose jobs and outputs could not all be read. */
export function incompleteClause(o: ToolSubmission): string {
  if (o["incomplete"] !== true) return "";
  return (
    `. Galaxy accepted the run as tool request '${String(o["tool_request_id"])}', but not all ` +
    "of its jobs and outputs could be read yet. Do not submit it again: it can still start " +
    "later, and would then run twice. Look for it with get_history_contents; if nothing " +
    "appears, this Galaxy's administrators have to look at its task queue"
  );
}

interface Reply extends ToolSubmission {
  jobs: Json[];
  outputs: Json[];
  output_collections: Json[];
  implicit_collections: Json[];
}

interface ToolRequest {
  id: string;
  state_message: unknown;
  jobs: { id: string }[];
  implicit_collections: { id: string; output_name: string }[];
}

const read = <T>(ctx: GalaxyContext, path: string, id: string) =>
  legacyGet<T>(ctx, path, { params: { path: { id } } });

function checkTime(ctx: GalaxyContext, deadline: number): void {
  ctx.signal?.throwIfAborted();
  if (Date.now() > deadline) throw new Error("Galaxy is still busy");
}

/** Fill in the jobs and outputs as POST /api/tools reports them. */
async function addResults(
  ctx: GalaxyContext,
  reply: Reply,
  request: ToolRequest,
  version: unknown,
  deadline: number,
): Promise<void> {
  reply.jobs = request.jobs.map((ref) => ({ id: ref.id, tool_version: version }));
  // Galaxy's list of jobs leaves out the version, and shows an administrator more fields.
  const listing = await legacyGet<Json[]>(ctx, "/api/jobs", {
    params: { query: { tool_request_id: request.id } },
  });
  const listed = new Map(
    listing.map((job) => [job["id"], Object.fromEntries(Object.entries(job).filter(([key]) => !adminJobFields.has(key)))]),
  );
  reply.jobs = reply.jobs.map((job) => ({ ...listed.get(job["id"]), ...job }));
  const collection = async (id: string, name: string) => ({
    ...(await read<Json & { elements: Element[] }>(ctx, "/api/dataset_collections/{id}", id)),
    output_name: name,
  });
  type Made = Record<string, { id: string }>;
  if (request.implicit_collections.length === 0) {
    for (const ref of request.jobs) {
      checkTime(ctx, deadline);
      const job = await read<{ outputs: Made; output_collections: Made }>(ctx, "/api/jobs/{id}", ref.id);
      for (const [name, made] of Object.entries(job.outputs)) {
        reply.outputs.push({ ...(await read<Json>(ctx, "/api/datasets/{id}", made.id)), output_name: name });
      }
      for (const [name, made] of Object.entries(job.output_collections)) {
        reply.output_collections.push(await collection(made.id, name));
      }
    }
    return;
  }

  // A mapped run can have hundreds of jobs: read their outputs off the collections they fill.
  for (const made of request.implicit_collections) {
    checkTime(ctx, deadline);
    const mapped = await collection(made.id, made.output_name);
    reply.implicit_collections.push(mapped);
    reply.outputs.push(...datasets(mapped).map((dataset) => ({ ...dataset, output_name: made.output_name })));
  }
}

interface Element {
  object: Json & { elements?: Element[] };
}

/** The datasets of a collection, however deep it is nested. */
function datasets(collection: { elements?: Element[] }): Json[] {
  return (collection.elements ?? []).flatMap(({ object }) => (object.elements ? datasets(object) : [object]));
}

/** POST /api/jobs has no way to say what these inputs ask for. */
class NoSuchForm extends Error {}

/**
 * Turn {"section|param": "5"} into {section: {param: 5}}.
 *
 * null means that only POST /api/tools can run these inputs as they are meant:
 * - a library dataset, which that endpoint copies into the history first
 * - a batch over plain values, which the other has no form for
 * - an unlinked batch: Galaxy 26.2's worker fails on two collections combined that way
 * - a key that is an option for the run itself, not an input of the tool
 */
export function nestedInputs(tool: Json, inputs: Json): Json | null {
  const left = new Map(Object.entries(inputs));
  let nested: Json;
  try {
    nested = level((tool["inputs"] ?? []) as Param[], left, "");
  } catch (err) {
    if (err instanceof NoSuchForm) return null;
    throw err;
  }
  if ([...left.keys()].some((key) => galaxyManagedKey.test(key))) return null;
  return { ...nested, ...Object.fromEntries(left) };
}

/** The values given for one level of the tree, taking the keys they came from. */
function level(params: Param[], left: Map<string, unknown>, prefix: string): Json {
  const out = new Map<string, unknown>();
  for (const param of params) {
    const { name, type } = param;
    if (!name || out.has(name)) continue;
    const key = `${prefix}${name}`;
    const under = [...left.keys()].filter((k) => k.startsWith(key)).map((k) => k.slice(key.length));
    if (left.has(key)) {
      // A group given whole is already nested, and is Galaxy's to check.
      const given = left.get(key);
      left.delete(key);
      out.set(name, typed(param, given));
    } else if (type === "repeat") {
      const found = new Set(under.flatMap((rest) => /^_(\d+)\|/.exec(rest)?.[1] ?? []).map(Number));
      const items = [...found].sort((a, b) => a - b);
      if (items.length > 0) {
        const given = items.map((n) => level(param.inputs ?? [], left, `${key}_${n}|`));
        while (given.length < Number(param.min ?? 0)) given.push({});
        out.set(name, given);
      }
    } else if ((type === "section" || type === "conditional") && under.some((rest) => rest.startsWith("|"))) {
      const children = type === "section" ? (param.inputs ?? []) : branch(param, left, key);
      out.set(name, level(children, left, `${key}|`));
    }
  }
  return Object.fromEntries(out);
}

/** A conditional's selector and the parameters of the case it selects. */
function branch(param: Param, left: Map<string, unknown>, key: string): Param[] {
  const test = param.test_param!;
  const given = `${key}|${test.name}`;
  let chosen = left.has(given) ? left.get(given) : test.value;
  if (test.type === "boolean") {
    chosen = scalar(test, chosen) === true ? test.truevalue : test.falsevalue;
  }
  return [test, ...(param.cases!.find((c) => c.value === chosen)?.inputs ?? [])];
}

/** One value in the JSON type its parameter declares. */
function typed(param: Param, value: unknown): unknown {
  const { type } = param;
  if (type === "data" || type === "data_collection") return datasetValue(param, value);
  if (isObject(value) && value["batch"]) throw new NoSuchForm();
  let given = value;
  if (param.multiple && typeof value === "string" && value !== "") {
    // An option's own value can hold a comma.
    const isOption = type === "select" && param.options?.some((option) => option[1] === value);
    given = isOption ? [value] : value.split(",");
  }
  return Array.isArray(given) ? given.map((item) => scalar(param, item)) : scalar(param, given);
}

function isObject(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function datasetValue(param: Param, value: unknown): unknown {
  if (!isObject(value)) return value;
  if (!Array.isArray(value["values"])) return reference(value);
  const values = value["values"].map(reference);
  if (value["batch"]) {
    if (value["linked"] === false) throw new NoSuchForm();
    return { __class__: "Batch", values };
  }
  return param.multiple || values.length > 1 ? values : (values[0] ?? null);
}

/** A dataset or collection without the extra keys a listing gives it, such as its name. */
function reference(value: unknown): unknown {
  if (!isObject(value) || !("src" in value)) return value;
  if (value["src"] === "ldda") throw new NoSuchForm();
  return Object.fromEntries(
    ["src", "id", "map_over_type"].flatMap((key) => (key in value ? [[key, value[key]]] : [])),
  );
}

function scalar(param: Param, value: unknown): unknown {
  const { type } = param;
  if ((type === "text" || type === "select") && typeof value === "number") return String(value);
  if (typeof value !== "string") return value;
  let text = value.trim();
  if (text === "" && ["integer", "float", "data_column"].includes(type ?? "")) return null;
  if (type === "data_column") text = text.replace(/^c/, "");
  if ((type === "integer" || type === "data_column") && /^[+-]?[0-9]+$/.test(text)) {
    // Past this a JSON number would be another number.
    return Number.isSafeInteger(Number(text)) ? Number(text) : value;
  }
  if (type === "float" && /^[+-]?([0-9]+\.?[0-9]*|\.[0-9]+)([eE][+-]?[0-9]+)?$/.test(text)) return Number(text);
  if (type === "boolean") {
    // A caller may also send what the tool's command line gets for each.
    if (/^true$/i.test(text) || (text !== "" && text === param.truevalue)) return true;
    if (/^false$/i.test(text) || (text !== "" && text === param.falsevalue)) return false;
  }
  return value;
}
