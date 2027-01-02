"""FastMCP settings that have to be in place before anything imports fastmcp.

FastMCP builds its settings from ./.env the first time it is imported, which would let a cloned
repository pick the transport and the listener. The server reads .env itself.

It also formats its log with rich, which holds up every other request while it draws a failed tool
call's traceback: a quarter of a second, and seconds when Galaxy's error is a long page.

An exported FASTMCP_ENV_FILE or FASTMCP_ENABLE_RICH_LOGGING still wins.
"""

import os
import sys

# Too late when something (the fastmcp CLI, a host) imported fastmcp first: it has already read
# ./.env, and the startup warning must not call those settings skipped.
FASTMCP_READ_DOTENV = "fastmcp" in sys.modules and "FASTMCP_ENV_FILE" not in os.environ

os.environ.setdefault("FASTMCP_ENV_FILE", os.devnull)
os.environ.setdefault("FASTMCP_ENABLE_RICH_LOGGING", "false")
