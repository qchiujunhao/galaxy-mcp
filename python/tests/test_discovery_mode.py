"""Phase 3: CodeMode discovery mode toggle.

Verifies that setting GALAXY_MCP_DISCOVERY_MODE=code collapses the full tool
catalog into CodeMode's meta-tools (search / get_schema / run_galaxy_tool),
and that the default behavior is unchanged.

The server module instantiates FastMCP at import time, so each mode is exercised
in a fresh subprocess to avoid module-reload pollution of sibling tests.
"""

import json
import os
import subprocess
import sys
import textwrap


def _tool_names(env_mode: str | None) -> set[str]:
    env = os.environ.copy()
    env.pop("GALAXY_MCP_DISCOVERY_MODE", None)
    if env_mode is not None:
        env["GALAXY_MCP_DISCOVERY_MODE"] = env_mode

    script = textwrap.dedent(
        """
        import asyncio, json
        from galaxy_mcp import server
        tools = asyncio.run(server.mcp.list_tools(run_middleware=False))
        print(json.dumps(sorted(t.name for t in tools)))
        """
    )
    result = subprocess.run(
        [sys.executable, "-c", script], env=env, capture_output=True, text=True, check=True
    )
    return set(json.loads(result.stdout.strip().splitlines()[-1]))


def test_full_mode_exposes_all_tools():
    names = _tool_names(None)
    assert "connect" in names
    assert "get_histories" in names
    assert "run_galaxy_tool" not in names
    assert "get_schema" not in names


def test_code_mode_exposes_meta_tools_only():
    names = _tool_names("code")
    assert names == {"search", "get_schema", "run_galaxy_tool"}


def test_unknown_mode_falls_back_to_full():
    names = _tool_names("bogus")
    assert "connect" in names
    assert "run_galaxy_tool" not in names


def _instructions(env_mode: str | None, **filters: str) -> str:
    env = os.environ.copy()
    for name in ("INCLUDE_TAGS", "EXCLUDE_TAGS", "EXCLUDE_TOOLS"):
        env.pop(f"GALAXY_MCP_{name}", None)
    env.update(filters)
    env.pop("GALAXY_MCP_DISCOVERY_MODE", None)
    if env_mode is not None:
        env["GALAXY_MCP_DISCOVERY_MODE"] = env_mode

    script = textwrap.dedent(
        """
        import asyncio
        from fastmcp import Client
        from galaxy_mcp import server

        async def main():
            async with Client(server.mcp) as client:
                print(client.instructions or '', end='')

        asyncio.run(main())
        """
    )
    result = subprocess.run(
        [sys.executable, "-c", script], env=env, capture_output=True, text=True, check=True
    )
    return result.stdout


def test_full_mode_instructions_cover_galaxy_workflow():
    text = _instructions(None)
    assert "Galaxy MCP" in text
    assert "search_tools_by_name" in text  # the MCP-tool vs Galaxy-tool gotcha
    assert "search_iwc_workflows" in text
    # Code-mode-specific guidance must NOT leak into full mode
    assert "run_galaxy_tool" not in text
    assert "call_tool" not in text


def test_code_mode_instructions_add_meta_tool_guidance():
    text = _instructions("code")
    assert "search_tools_by_name" in text  # base content still present
    assert "run_galaxy_tool" in text
    # Some clients cut the text at 2,048 characters, and nothing works without this part.
    assert "`call_tool(name: str, params: dict) -> Any`" in text[:2048]
    assert "await call_tool('search_tools_by_name', {'query': 'fastqc'})" in text[:2048]


def test_instructions_name_no_hidden_tool():
    lines = _instructions(None).split("\n")

    def without(tool: str) -> str:
        assert any(f"`{tool}`" in line for line in lines)
        return "\n".join(line for line in lines if f"`{tool}`" not in line)

    assert _instructions(None, GALAXY_MCP_EXCLUDE_TAGS="pages") == without("list_pages")
    assert _instructions(None, GALAXY_MCP_EXCLUDE_TOOLS="run_tool") == without("run_tool")
    core = _instructions(None, GALAXY_MCP_INCLUDE_TAGS="core")
    assert "`run_tool`" in core
    assert "`list_pages`" not in core


def test_code_mode_instructions_name_no_hidden_tool():
    full = _instructions("code").split("\n")
    shown = _instructions("code", GALAXY_MCP_EXCLUDE_TOOLS="search_tools_by_name")
    assert shown.split("\n") == [line for line in full if "search_tools_by_name" not in line]
    assert "run_galaxy_tool" in shown


def test_code_mode_without_pydantic_monty_raises_clear_error():
    """If pydantic_monty is missing, server import should fail with a setup hint."""
    env = os.environ.copy()
    env["GALAXY_MCP_DISCOVERY_MODE"] = "code"

    script = textwrap.dedent(
        """
        import sys
        import importlib.abc

        class Blocker(importlib.abc.MetaPathFinder):
            def find_spec(self, name, path, target=None):
                if name == 'pydantic_monty' or name.startswith('pydantic_monty.'):
                    raise ImportError('blocked for test')
                return None

        sys.modules.pop('pydantic_monty', None)
        sys.meta_path.insert(0, Blocker())
        from galaxy_mcp import server  # noqa: F401
        """
    )
    result = subprocess.run([sys.executable, "-c", script], env=env, capture_output=True, text=True)
    assert result.returncode != 0
    assert "code-mode" in result.stderr
    assert "galaxy-mcp[code-mode]" in result.stderr
