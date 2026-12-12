# @galaxyproject/galaxy-mcp

A [Model Context Protocol](https://modelcontextprotocol.io) server (Node) that
exposes [Galaxy](https://galaxyproject.org/) agent operations -- histories,
datasets, tools, workflows, pages, and the IWC catalog -- as MCP tools over stdio or
Streamable HTTP. Built
on [`@galaxyproject/galaxy-ops`](https://www.npmjs.com/package/@galaxyproject/galaxy-ops).

## Install / run

```bash
GALAXY_URL=https://usegalaxy.org/ GALAXY_API_KEY=your-api-key \
  npx @galaxyproject/galaxy-mcp
# -> "galaxy-mcp: connected on stdio"
```

Requires Node.js `>=22.19`. The server reads `GALAXY_URL` and `GALAXY_API_KEY`
from the environment and speaks MCP over stdio.

## Use with an MCP client

For example, in Claude Desktop's `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "galaxy": {
      "command": "npx",
      "args": ["-y", "@galaxyproject/galaxy-mcp"],
      "env": {
        "GALAXY_URL": "https://usegalaxy.org/",
        "GALAXY_API_KEY": "your-api-key"
      }
    }
  }
}
```

Every operation is registered as an MCP tool; read-only operations are flagged
with `readOnlyHint`. The one exception is uploading a user's file, which a server
offers one way: `upload_file` where it can read the caller's files (stdio, or `GALAXY_MCP_ALLOW_LOCAL_FILES=1`), and `start_file_upload` and `finish_file_upload` everywhere else.

## Serving over HTTP

```bash
GALAXY_URL=https://usegalaxy.org/ GALAXY_API_KEY=your-api-key \
  npx @galaxyproject/galaxy-mcp --transport streamable-http --port 8000
# -> "galaxy-mcp: listening on http://127.0.0.1:8000/"
```

The flags and environment variables are the [Python server's](https://github.com/galaxyproject/galaxy-mcp/tree/main/python#serving-over-http):
`--transport` / `GALAXY_MCP_TRANSPORT`, `--host` / `GALAXY_MCP_HOST` (default
`127.0.0.1`), `--port` / `GALAXY_MCP_PORT` (default `8000`) and `--path` /
`GALAXY_MCP_HTTP_PATH` (default `/`). Requests are stateless: each POST is answered
on its own, so there is no MCP session, `GET` and `DELETE` are not served, and the
server sends nothing outside the response to a request. None of the tools need more.

There is no OAuth on this server yet, so every caller acts with the configured
`GALAXY_API_KEY`. It applies the same guards the Python server applies without OAuth:

- **Loopback by default.** Binding to any other address is refused unless
  `--allow-unauthenticated` (`GALAXY_MCP_ALLOW_UNAUTHENTICATED=1`) says something
  else controls who can reach the listener, such as a container port published only
  to loopback or an authenticating reverse proxy.
- **Host and Origin checks.** Requests must carry a loopback `Host`, and browser
  requests are only answered for pages served from the same machine. Add names with
  `GALAXY_MCP_ALLOWED_HOSTS` and `GALAXY_MCP_ALLOWED_ORIGINS` (comma-separated; `*`
  disables the check).
- **No server-filesystem access.** `upload_file` and `download_dataset` with
  `file_path` would use paths on the machine running the server. Over HTTP the server
  offers `start_file_upload` and `finish_file_upload` in place of `upload_file`, so the
  client sends the bytes to Galaxy itself, and `download_dataset` refuses a `file_path`.
  A trusted single-user deployment can turn local files back on with
  `GALAXY_MCP_ALLOW_LOCAL_FILES=1`, which offers `upload_file` instead.

The older HTTP+SSE transport the Python server also offers (`--transport sse`) is deprecated
in MCP and not provided here.

## Use as a library

A program that builds the server itself, for example to serve it behind its own
authentication, imports it instead of running the command:

```ts
import { createGalaxyContext } from "@galaxyproject/galaxy-ops";
import { buildServer, createHttpHandler } from "@galaxyproject/galaxy-mcp";

const handle = createHttpHandler({
  path: "/mcp",
  allowedHosts: new Set(["mcp.example.org"]),
  allowedOrigins: new Set(),
  newServer: (req) =>
    buildServer(createGalaxyContext({ baseUrl: "https://usegalaxy.org", apiKey: keyFor(req) }), {
      allowLocalFiles: false,
    }),
});
```

`buildServer` returns an MCP server for one Galaxy context, and `createHttpHandler` answers
Streamable HTTP requests with the Host and Origin checks above. `newServer` is called once per
request with that request, so an embedder can build the server for the caller its own
authentication identified (`keyFor` above stands for that lookup). Turn away a caller it cannot
identify with its own 401 before the request reaches the handler: a throw from `newServer` is
answered with 500 and logged as a failure. The package also exports `startHttpServer`, `httpConfig`,
`HttpStartupError`, `toolNames`, `toolAnnotations` and the `ALLOW_LOCAL_FILES_ENV` and `APPS_ENV`
variable names, with their types.

## Cards (MCP Apps)

With `GALAXY_MCP_APPS=1` the server also offers cards for
[MCP Apps](https://github.com/modelcontextprotocol/ext-apps) hosts, over either transport.
They are off by default, which keeps the tool list identical to the Python server's.

| Tool | Card |
| --- | --- |
| `show_histories` | The user's histories. Returns what `get_histories` returns. |
| `show_history` | One history's datasets and collections, titled with its name. Returns what `get_history_contents` returns, plus the name as `history_name` and, where the card can upload, Galaxy's tus endpoint as `upload_endpoint` and, as `history_uploadable`, whether the history is the user's own and not deleted, purged or archived. |
| `show_datasets` | Only the datasets an agent chose, in its order, with an optional caption shown as the assistant's note. |

Reads stay card-free. An agent looks things up with `get_*` and calls a `show_*` tool only when the
user wants to see something, at most once per reply. To show "the latest successful datasets", for
example, it reads with `get_history_contents(order="create_time-dsc")`, picks the datasets whose
state is `ok`, and passes their ids to `show_datasets`. Galaxy supplies every name and state. An id
that is not in the history, or that the user cannot access, is shown as such.

A card shows five rows, and Show more reveals rows it already holds before it fetches the next page.
Show less hides rows again, and Collapse leaves only the header with the card's scope and count. Rows
open into their details within the card, and Full screen appears where the host offers it. A card is a
self-contained page with no external resources. It reads only through tool calls the host relays,
so it never holds a Galaxy credential, and the server declares that it may call only the reads it
pages through or reopens, plus the two upload tools where the history card has its Upload file button; hosts
that honour `_meta.ui.visibility` enforce this. The history card's Upload file is the one place a
card reaches Galaxy itself: it probes the upload route when the card opens, and sends the file to
the upload address `start_file_upload` returned. Hosts
without MCP Apps just see the `show_*` tools' results.

Where the server offers `start_file_upload` and `finish_file_upload` (HTTP without
`GALAXY_MCP_ALLOW_LOCAL_FILES`), the `show_history` card has an Upload file button. The user picks a
file, the card opens the upload with `start_file_upload`, sends the bytes from the frame straight to
Galaxy with tus, adds the dataset with `finish_file_upload` and refreshes. The card may call those two
tools as well, and its resource declares the Galaxy origins in `_meta.ui.csp.connectDomains` so the
host lets the frame reach them. The card first probes Galaxy's upload route from the frame and shows
the button only if that works: the route must answer cross-origin requests from the frame's opaque
(`null`) origin and expose the tus headers. tusd or rustus in front of Galaxy does; Galaxy's own
handling does not expose them, so without one the proxy in front of Galaxy has to add them. The
button also shows only on a history the user owns that is not deleted, purged or archived.

## Tool arguments

Parameters are spelled the way the [Python MCP server](https://github.com/galaxyproject/galaxy-mcp/tree/main/python)
spells them -- `history_id`, `tool_id`, `io_details` -- so one `tools/call` payload
works against either server:

```json
{
  "method": "tools/call",
  "params": {
    "name": "get_history_details",
    "arguments": { "history_id": "f2db41e1fa331b3e" }
  }
}
```

Keys *inside* an object-valued argument -- a workflow's `inputs`, a user tool's
`representation` -- are your own data and are sent to Galaxy exactly as written.

Every tool is closed to arguments it does not declare, exactly as the Python
server's schemas are, so a name nobody asked for is refused rather than dropped:

```
Unrecognized parameter: "historyId" -- did you mean "history_id"?
```

Since 0.2.0 the camelCase names used by
[`@galaxyproject/galaxy-ops`](https://www.npmjs.com/package/@galaxyproject/galaxy-ops)
are therefore not parameters of this server. Importing an op from that package
still uses camelCase, and `galaxy-cli`'s flags are unchanged.

A tool's description names its parameters in the spelling this server accepts
them, so a tool that tells you to pass `section_id` is telling you something you
can pass.

## Documentation

See the [TypeScript workspace README](https://github.com/galaxyproject/galaxy-mcp/tree/main/typescript#readme)
for the full list of operations exposed as tools.

## License

[MIT](https://github.com/galaxyproject/galaxy-mcp/blob/main/LICENSE)
