"""A Galaxy that answers slowly, or never, holds up only the calls that wait for it."""

from __future__ import annotations

import asyncio
import json
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
import requests
from fastmcp import Client

from galaxy_mcp import client, tus_upload
from galaxy_mcp.client import GalaxyInstance
from galaxy_mcp.server import mcp


class _Galaxy(ThreadingHTTPServer):
    """Answers /api/users/current; every other request waits until the test ends."""

    daemon_threads = True

    def __init__(self) -> None:
        super().__init__(("127.0.0.1", 0), _Handler)
        self.waiting = threading.Event()
        self.ended = threading.Event()
        self.url = f"http://127.0.0.1:{self.server_port}"


class _Handler(BaseHTTPRequestHandler):
    server: _Galaxy

    def do_GET(self) -> None:
        if not self.path.startswith("/api/users/current"):
            self.server.waiting.set()
            self.server.ended.wait(5)
            return
        body = json.dumps({"id": "u1", "username": "someone"}).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self) -> None:
        self.do_GET()

    def log_message(self, *_args: object) -> None:
        pass


@pytest.fixture
def galaxy() -> Iterator[_Galaxy]:
    server = _Galaxy()
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield server
    server.ended.set()
    server.shutdown()
    server.server_close()


async def _one_stuck_one_answered(galaxy: _Galaxy) -> None:
    async with Client(mcp) as caller:
        await caller.call_tool("connect", {"url": galaxy.url, "api_key": "key"})
        stuck = asyncio.create_task(caller.call_tool("get_histories", {}))
        try:
            assert await asyncio.to_thread(galaxy.waiting.wait, 10)
            answered = await asyncio.wait_for(caller.call_tool("get_user", {}), 3)
            assert answered.structured_content is not None
            assert answered.structured_content["data"]["username"] == "someone"
            assert not stuck.done()
        finally:
            galaxy.ended.set()
            await asyncio.gather(stuck, return_exceptions=True)


def test_a_call_does_not_wait_for_another_calls_answer(galaxy: _Galaxy) -> None:
    asyncio.run(_one_stuck_one_answered(galaxy))


def test_a_request_gives_up_on_an_answer_that_never_comes(
    galaxy: _Galaxy, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(client, "REQUEST_TIMEOUT", (10, 0.2))
    gi = GalaxyInstance(url=galaxy.url, key="key")
    with pytest.raises(requests.Timeout):
        gi.histories.get_histories()


def test_an_upload_gives_up_on_an_answer_that_never_comes(
    galaxy: _Galaxy, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setattr(tus_upload, "REQUEST_TIMEOUT", (10, 0.2))
    reads = tmp_path / "reads.fastq"
    reads.write_text("@r\n")
    with pytest.raises(Exception, match="timed out"):
        tus_upload.upload_via_tus(galaxy.url, "key", str(reads))
