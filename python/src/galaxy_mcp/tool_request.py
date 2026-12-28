"""run_tool through Galaxy's tool request API, POST /api/jobs.

That API takes nested, typed inputs, built here from run_tool's flat ones. Port of this in the
other server: tool-request.ts; change both.

Galaxy's own web form does the same before it submits (buildNestedState in
client/src/components/Form/utilities.js), from the same io_details tree. Nothing here
judges an input: a key the tool does not have is passed on as it came, because Galaxy
refuses it by name.
"""

import re
import time
from typing import Any

from bioblend.galaxy import GalaxyInstance

from galaxy_mcp.tool_inputs import is_galaxy_managed_key

# How long a run waits for Galaxy's jobs and outputs, and how often it asks. MCP clients
# commonly give up on a call after 60 seconds, and one that does would submit again.
REQUEST_TIMEOUT_SECONDS = 25.0
REQUEST_POLL_SECONDS = 0.5

ADMIN_JOB_FIELDS = {
    "command_line",
    "external_id",
    "handler",
    "job_runner_name",
    "user_email",
    "user_id",
}


class ToolRequestRejectedError(ValueError):
    """Galaxy took the request and then could not make its jobs."""


def takes_tool_requests(gi: GalaxyInstance) -> bool:
    """Whether this Galaxy wants tools submitted through POST /api/jobs.

    The switch its own web form reads. A server older than 26.1 does not name it, and one
    without Celery cannot run a request; both keep POST /api/tools, as does one whose
    configuration cannot be read.
    """
    keys = ("enable_tool_requests", "enable_celery_tasks")
    try:
        said = _get(gi, "configuration", keys=",".join(keys))
        return all(said.get(key) is True for key in keys)
    except Exception:  # noqa: BLE001 -- the old endpoint takes the run either way
        return False


def submit_tool_request(
    gi: GalaxyInstance, payload: dict[str, Any], version: str
) -> dict[str, Any]:
    """Submit a run through POST /api/jobs and answer as POST /api/tools does.

    Galaxy checks the inputs first and refuses a wrong name or type with a 400. The jobs are
    made by a worker afterwards, so this waits for them, and raises ToolRequestRejectedError
    for a request that fails there.

    From the moment Galaxy accepts the request the run is under way, so a slow or failed read
    after that may not look like a failed run: a caller would submit it again. The reply then
    holds what is known so far, with incomplete set.
    """
    body = {**payload, "tool_version": version, "strict": True}
    request_id = gi.make_post_request(f"{gi.url}/jobs", payload=body)["tool_request_id"]
    reply: dict[str, Any] = {
        "tool_request_id": request_id,
        "jobs": [],
        "outputs": [],
        "output_collections": [],
        "implicit_collections": [],
    }
    deadline = time.monotonic() + REQUEST_TIMEOUT_SECONDS
    try:
        request = _finished_request(gi, request_id, deadline)
    except Exception:  # noqa: BLE001 -- the run is under way whatever a read says
        return {**reply, "incomplete": True}

    reason = None
    if request["state"] == "failed":
        said = request["state_message"]
        reason = (said.get("err_msg") if isinstance(said, dict) else said) or "no reason given"
    elif not request["jobs"] and not request["implicit_collections"]:
        # Galaxy ends a request as submitted even when it could make none of its jobs.
        reason = "Galaxy made no job for it and gave no reason"
    if reason:
        raise ToolRequestRejectedError(
            f"Tool request for {payload['tool_id']} was rejected: {reason}"
        )

    try:
        _add_results(gi, reply, request, version, deadline)
    except Exception:  # noqa: BLE001 -- as above
        return {**reply, "incomplete": True}
    return reply


def incomplete_clause(result: Any) -> str:
    """What to say about a run whose jobs and outputs could not all be read."""
    if not (isinstance(result, dict) and result.get("incomplete")):
        return ""
    return (
        f". Galaxy accepted the run as tool request '{result['tool_request_id']}', but not all "
        "of its jobs and outputs could be read yet. Do not submit it again: it can still start "
        "later, and would then run twice. Look for it with get_history_contents; if nothing "
        "appears, this Galaxy's administrators have to look at its task queue"
    )


def _finished_request(gi: GalaxyInstance, request_id: str, deadline: float) -> dict[str, Any]:
    """The request once Galaxy has turned it into jobs or failed to."""
    while _get(gi, f"tool_requests/{request_id}/state") == "new":
        _check_time(deadline)
        time.sleep(REQUEST_POLL_SECONDS)
    request: dict[str, Any] = _get(gi, f"tool_requests/{request_id}")
    return request


def _add_results(
    gi: GalaxyInstance,
    reply: dict[str, Any],
    request: dict[str, Any],
    version: str,
    deadline: float,
) -> None:
    """Fill in the jobs and outputs as POST /api/tools reports them."""
    reply["jobs"] = [{"id": ref["id"], "tool_version": version} for ref in request["jobs"]]
    # Galaxy's list of jobs leaves out the version, and shows an administrator more fields.
    listed = {
        job["id"]: {key: job[key] for key in job if key not in ADMIN_JOB_FIELDS}
        for job in _get(gi, "jobs", tool_request_id=request["id"])
    }
    reply["jobs"] = [{**listed.get(job["id"], {}), **job} for job in reply["jobs"]]
    if not request["implicit_collections"]:
        for ref in request["jobs"]:
            _check_time(deadline)
            job = _get(gi, f"jobs/{ref['id']}")
            for name, made in job["outputs"].items():
                dataset = _get(gi, f"datasets/{made['id']}")
                reply["outputs"].append({**dataset, "output_name": name})
            for name, made in job["output_collections"].items():
                reply["output_collections"].append(_collection(gi, made["id"], name))
        return

    # A mapped run can have hundreds of jobs: read their outputs off the collections they fill.
    for made in request["implicit_collections"]:
        _check_time(deadline)
        collection = _collection(gi, made["id"], made["output_name"])
        reply["implicit_collections"].append(collection)
        reply["outputs"] += [
            {**dataset, "output_name": made["output_name"]} for dataset in _datasets(collection)
        ]


def _check_time(deadline: float) -> None:
    if time.monotonic() > deadline:
        raise TimeoutError


def _get(gi: GalaxyInstance, path: str, **query: str) -> Any:
    response = gi.make_get_request(f"{gi.url}/{path}", params=query)
    response.raise_for_status()
    return response.json()


def _collection(gi: GalaxyInstance, collection_id: str, output_name: str) -> dict[str, Any]:
    found = _get(gi, f"dataset_collections/{collection_id}")
    return {**found, "output_name": output_name}


def _datasets(collection: dict[str, Any]) -> list[dict[str, Any]]:
    """The datasets of a collection, however deep it is nested."""
    found: list[dict[str, Any]] = []
    for element in collection["elements"]:
        nested = "elements" in element["object"]
        found += _datasets(element["object"]) if nested else [element["object"]]
    return found


class _NoSuchFormError(Exception):
    """POST /api/jobs has no way to say what these inputs ask for."""


def nested_inputs(tool_info: dict[str, Any], inputs: dict[str, Any]) -> dict[str, Any] | None:
    """Turn {"section|param": "5"} into {"section": {"param": 5}}.

    None means that only POST /api/tools can run these inputs as they are meant:
    - a library dataset, which that endpoint copies into the history first
    - a batch over plain values, which the other has no form for
    - an unlinked batch: Galaxy 26.2's worker fails on two collections combined that way
    - a key that is an option for the run itself, not an input of the tool
    """
    left = dict(inputs)
    try:
        nested = _level(tool_info.get("inputs") or [], left, "")
    except _NoSuchFormError:
        return None
    if any(is_galaxy_managed_key(key) for key in left):
        return None
    return {**nested, **left}


def _level(params: list[dict[str, Any]], left: dict[str, Any], prefix: str) -> dict[str, Any]:
    """The values given for one level of the tree, taking the keys they came from."""
    out: dict[str, Any] = {}
    for param in params:
        name = param.get("name")
        if not name or name in out:
            continue
        key = f"{prefix}{name}"
        kind = param.get("type")
        if key in left:
            # A group given whole is already nested, and is Galaxy's to check.
            out[name] = _value(param, left.pop(key))
        elif kind == "repeat":
            pattern = re.compile(rf"{re.escape(key)}_(\d+)\|")
            found = {int(m[1]) for k in left if (m := pattern.match(k))}
            items = [_level(param["inputs"], left, f"{key}_{n}|") for n in sorted(found)]
            if items:
                out[name] = items + [{}] * (int(param.get("min") or 0) - len(items))
        elif kind in ("section", "conditional") and any(k.startswith(f"{key}|") for k in left):
            children = param["inputs"] if kind == "section" else _branch(param, left, key)
            out[name] = _level(children, left, f"{key}|")
    return out


def _branch(param: dict[str, Any], left: dict[str, Any], key: str) -> list[dict[str, Any]]:
    """A conditional's selector and the parameters of the case it selects."""
    test = param["test_param"]
    chosen = left.get(f"{key}|{test['name']}", test.get("value"))
    if test.get("type") == "boolean":
        chosen = test.get("truevalue" if _scalar(test, chosen) is True else "falsevalue")
    children: list[dict[str, Any]] = next(
        (case["inputs"] for case in param["cases"] if case["value"] == chosen), []
    )
    return [test, *children]


def _value(param: dict[str, Any], value: Any) -> Any:
    """One value in the JSON type its parameter declares."""
    kind = param.get("type")
    if kind in ("data", "data_collection"):
        return _dataset_value(param, value)
    if isinstance(value, dict) and value.get("batch"):
        raise _NoSuchFormError
    if param.get("multiple") and isinstance(value, str) and value:
        # An option's own value can hold a comma.
        options = param.get("options") or [] if kind == "select" else []
        is_option = any(option[1] == value for option in options)
        value = [value] if is_option else value.split(",")
    if isinstance(value, list):
        return [_scalar(param, item) for item in value]
    return _scalar(param, value)


def _dataset_value(param: dict[str, Any], value: Any) -> Any:
    if not isinstance(value, dict):
        return value
    if not isinstance(value.get("values"), list):
        return _reference(value)
    values = [_reference(item) for item in value["values"]]
    if value.get("batch"):
        if value.get("linked") is False:
            raise _NoSuchFormError
        return {"__class__": "Batch", "values": values}
    if param.get("multiple") or len(values) > 1:
        return values
    return values[0] if values else None


def _reference(value: Any) -> Any:
    """A dataset or collection without the extra keys a listing gives it, such as its name."""
    if not (isinstance(value, dict) and "src" in value):
        return value
    if value["src"] == "ldda":
        raise _NoSuchFormError
    return {key: value[key] for key in ("src", "id", "map_over_type") if key in value}


def _scalar(param: dict[str, Any], value: Any) -> Any:
    kind = param.get("type")
    if kind in ("text", "select") and type(value) in (int, float):
        return str(value)
    if isinstance(value, float) and kind == "integer" and value.is_integer():
        return int(value)
    if not isinstance(value, str):
        return value
    text = value.strip()
    if text == "" and kind in ("integer", "float", "data_column"):
        return None
    if kind == "data_column":
        text = text.removeprefix("c")
    if kind in ("integer", "data_column") and re.fullmatch(r"[+-]?[0-9]+", text):
        return int(text)
    if kind == "float" and re.fullmatch(r"[+-]?([0-9]+\.?[0-9]*|\.[0-9]+)([eE][+-]?[0-9]+)?", text):
        return float(text)
    if kind == "boolean":
        # A caller may also send what the tool's command line gets for each.
        for on, spelling in ((True, param.get("truevalue")), (False, param.get("falsevalue"))):
            if text.lower() == str(on).lower() or (text and text == spelling):
                return on
    return value
