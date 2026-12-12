"""Where a Galaxy's uploads go, replayed from contract/upload-route.json."""

import json
from pathlib import Path
from urllib.parse import urlsplit

import pytest
import requests

from galaxy_mcp.tus_upload import UPLOAD_ROUTE, upload_route

CASES = json.loads(
    (Path(__file__).resolve().parents[2] / "contract" / "upload-route.json").read_text()
)["cases"]


@pytest.mark.parametrize("case", CASES, ids=[case["galaxy_url"] for case in CASES])
def test_upload_route_matches_the_contract(case):
    assert upload_route(case["galaxy_url"]) == (case["origin"], case["prefix"])


@pytest.mark.parametrize("galaxy_url", ["https://ΣΟΣ.example", "https://FAẞ.example/"])
def test_upload_route_goes_to_the_host_requests_sends_galaxy_calls_to(galaxy_url):
    # Hosts that requests and a browser spell differently: Python's upload follows requests.
    prepared = requests.PreparedRequest()
    prepared.prepare_url(galaxy_url, None)
    assert upload_route(galaxy_url)[0] == f"https://{urlsplit(prepared.url).hostname}"


def test_upload_route_is_where_the_creation_post_goes():
    # The base resolves to /team//; trimming it before adding the route would drop a slash.
    galaxy_url = "https://galaxy.example/team//."
    prepared = requests.PreparedRequest()
    prepared.prepare_url(f"{galaxy_url}{UPLOAD_ROUTE}/", None)
    sent = urlsplit(str(prepared.url)).path
    assert upload_route(galaxy_url)[1] == sent == "/team//api/upload/resumable_upload/"
