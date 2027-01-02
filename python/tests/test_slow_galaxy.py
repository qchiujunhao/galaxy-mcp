"""A Galaxy that answers slowly, or never, holds up only the calls that wait for it."""

from __future__ import annotations

import asyncio
import json
import threading
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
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
        # When set, /api/users/current waits here so every caller must be in flight at once.
        self.barrier: threading.Barrier | None = None
        self.url = f"http://127.0.0.1:{self.server_port}"


class _Handler(BaseHTTPRequestHandler):
    server: _Galaxy

    def do_GET(self) -> None:
        if self.path.startswith("/api/upload"):
            self.send_response(201)
            self.send_header("Location", f"{self.server.url}/api/upload/resumable_upload/abc")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if not self.path.startswith("/api/users/current"):
            self.server.waiting.set()
            self.server.ended.wait(5)
            return
        if self.server.barrier is not None:
            # Return only once every caller has arrived: proof they run at once, not in turn.
            self.server.barrier.wait(timeout=5)
        # Echo the key this request carried, so a test can see each call kept its own header.
        body = json.dumps(
            {"id": "u1", "username": "someone", "seen_key": self.headers.get("x-api-key")}
        ).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self) -> None:
        self.do_GET()

    def do_HEAD(self) -> None:
        self.send_response(200)
        self.send_header("Upload-Offset", "0")
        self.end_headers()

    def do_PATCH(self) -> None:
        """Take the body more slowly than REQUEST_TIMEOUT's first half allows."""
        size = int(self.headers["Content-Length"])
        self.server.ended.wait(1)
        self.rfile.read(size)
        self.send_response(204)
        self.send_header("Upload-Offset", str(size))
        self.end_headers()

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


def test_the_version_lookup_gives_up_sooner(
    galaxy: _Galaxy, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(client, "VERSION_TIMEOUT", 0.2)
    with pytest.raises(requests.Timeout):
        GalaxyInstance(url=galaxy.url, key="key").config.get_version()


def test_parallel_calls_each_carry_their_own_key(galaxy: _Galaxy) -> None:
    # Many calls at once on one connection, and on connections with different keys. The barrier
    # only lets a request answer once all of them have arrived, so they must run together, not in
    # turn (they would under the old per-instance lock). Each answer echoes the key its request
    # carried, proving the shared headers do not cross between calls or between connections.
    per_key = 6
    keys = ["a" * 32, "b" * 32]
    galaxy.barrier = threading.Barrier(per_key * len(keys))
    instances = {key: GalaxyInstance(url=galaxy.url, key=key) for key in keys}

    def ask(key: str) -> tuple[str, str]:
        seen = instances[key].users.get_current_user()["seen_key"]
        return key, seen

    calls = [key for key in keys for _ in range(per_key)]
    with ThreadPoolExecutor(len(calls)) as pool:
        results = list(pool.map(ask, calls))

    assert sorted(results) == sorted((key, key) for key in calls)


def test_a_slow_uplink_still_uploads(
    galaxy: _Galaxy, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setattr(tus_upload, "REQUEST_TIMEOUT", (0.3, 10))
    reads = tmp_path / "reads.fastq"
    reads.write_bytes(b"A" * tus_upload.UPLOAD_CHUNK_SIZE)
    assert tus_upload.upload_via_tus(galaxy.url, "key", str(reads)) == "abc"
