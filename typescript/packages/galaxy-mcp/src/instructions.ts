/**
 * How to use this server, sent to every client that connects. The Python server sends the same
 * text, word for word; contract/mcp-surface.json holds it.
 *
 * The first four lines matter most, because clients shorten a long text. Each line stands on its
 * own, so one that names a hidden tool can be left out.
 */
const LINES = [
  "Galaxy MCP runs bioinformatics tools on data kept in Galaxy histories. Most tasks go the " +
    "same way: pick or create a history, upload data, run a tool, then read its results.",
  "- Submit a run once and wait until it finishes, fails or pauses, however long.",
  "- Read results from text or tabular outputs, and ask for one when a tool offers it as an " +
    "option. HTML and PDF reports are for the user to open.",
  "- For a chart, plot those data yourself. If they are too large to read, summarise them with " +
    "a Galaxy tool first.",
  "- Galaxy tools (FastQC, Bowtie2, ...) are programs inside Galaxy, not MCP tools. Find them " +
    "with `search_tools_by_name` or `search_tools_by_keywords`.",
  "- Take a Galaxy tool's input names from `get_tool_input_template`.",
  "- Run a Galaxy tool with `run_tool`.",
  "- A tool made with `create_user_tool` runs with `run_user_tool`, by its UUID.",
  "- `get_dataset_details` reads the start of a text output. Raise `preview_lines` to read " +
    "more, up to the first megabyte, which is all Galaxy sends.",
  "- With several Galaxies connected, name one in `server`. An id belongs to the Galaxy it came " +
    "from, so pass the same `server` with it.",
  "- For a multi-step analysis, first look for a vetted workflow from the Intergalactic " +
    "Workflow Commission (IWC) with `search_iwc_workflows`, then use `import_workflow_from_iwc` " +
    "and `invoke_workflow`.",
  "- Pages are Galaxy-flavored markdown documents: one attached to a history is a Notebook, a " +
    "standalone one a Report. Use `list_pages`, `get_page`, `create_page` and `update_page`, and " +
    "for earlier versions `list_page_revisions`, `get_page_revision` and `revert_page_revision`. " +
    "Their directives take encoded dataset ids, as in " +
    "`history_dataset_display(history_dataset_id=<encoded-dataset-id>)`.",
];

/** The instructions of a server that hides these tools: no line names a tool it does not have. */
export function instructionsWithout(hidden: Iterable<string>): string {
  const names = [...hidden].map((name) => `\`${name}\``);
  return LINES.filter((line) => !names.some((name) => line.includes(name))).join("\n");
}
