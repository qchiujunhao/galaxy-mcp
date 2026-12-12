"""Where a Galaxy's uploads go, replayed from contract/upload-route.json."""

import json
from pathlib import Path

import pytest

from galaxy_mcp.tus_upload import upload_route

CASES = json.loads(
    (Path(__file__).resolve().parents[2] / "contract" / "upload-route.json").read_text()
)["cases"]


@pytest.mark.parametrize("case", CASES, ids=[case["galaxy_url"] for case in CASES])
def test_upload_route_matches_the_contract(case):
    assert upload_route(case["galaxy_url"]) == (case["origin"], case["prefix"])
