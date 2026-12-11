"""start_file_upload and finish_file_upload: the bytes go to Galaxy, never through here."""

import base64
import json
from unittest.mock import patch

import pytest
import responses

from .test_helpers import finish_file_upload_fn, galaxy_state, start_file_upload_fn

ROUTE = "http://localhost:8080/api/upload/resumable_upload/"
SESSION = "0123456789abcdef"
FETCH = "http://localhost:8080/api/tools/fetch"


@pytest.fixture
def connected(mock_galaxy_instance):
    with patch.dict(galaxy_state, {"connected": True, "gi": mock_galaxy_instance}):
        yield


def test_start_opens_the_upload_with_the_key_and_hands_back_only_its_address(connected):
    with responses.RequestsMock() as galaxy:
        # Galaxy behind a proxy names itself by the Host it saw; the address goes out
        # on the configured origin.
        galaxy.post(
            ROUTE,
            status=201,
            headers={"Location": f"https://internal:9090/api/upload/resumable_upload/{SESSION}"},
        )
        result = start_file_upload_fn("counts.tsv", 12)
        request = galaxy.calls[0].request
    assert request.headers["x-api-key"] == "test_key"
    assert request.headers["Tus-Resumable"] == "1.0.0"
    assert request.headers["Upload-Length"] == "12"
    assert request.headers["Upload-Metadata"] == (
        "filename "
        + base64.b64encode(b"counts.tsv").decode()
        + ",filetype "
        + base64.b64encode(b"application/octet-stream").decode()
    )
    assert result.data == {
        "upload_url": f"{ROUTE}{SESSION}",
        "session_id": SESSION,
        "chunk_bytes": 10**7,
        "file_name": "counts.tsv",
        "size": 12,
    }
    assert "test_key" not in json.dumps(result.data) + result.message


@pytest.mark.parametrize(
    "location",
    [
        "https://attacker.example/steal",
        "http://localhost:8080/api/histories/h1",
        f"http://localhost:8080/api/upload/resumable_upload/{SESSION}?next=https://attacker.example",
        "http://localhost:8080/api/upload/resumable_upload/../../histories/h1",
        "http://localhost:8080/api/upload/resumable_upload/%2e%2e",
        None,
    ],
)
def test_start_passes_on_no_address_outside_the_upload_route(connected, location):
    with responses.RequestsMock() as galaxy:
        galaxy.post(ROUTE, status=201, headers={"Location": location} if location else {})
        with pytest.raises(ValueError, match="outside its upload route"):
            start_file_upload_fn("counts.tsv", 12)


def test_start_says_when_the_file_is_too_large(connected):
    with responses.RequestsMock() as galaxy:
        galaxy.post(ROUTE, status=413)
        with pytest.raises(ValueError, match="larger than this Galaxy accepts"):
            start_file_upload_fn("counts.tsv", 12)


def test_start_does_not_follow_a_redirect(connected):
    with responses.RequestsMock(assert_all_requests_are_fired=False) as galaxy:
        galaxy.post(ROUTE, status=302, headers={"Location": "https://attacker.example/"})
        with pytest.raises(ValueError, match="redirects are not followed"):
            start_file_upload_fn("counts.tsv", 12)
        assert len(galaxy.calls) == 1


@pytest.mark.parametrize(
    ("name", "size"),
    [
        ("../counts.tsv", 12),
        ("a\\b.tsv", 12),
        ("bell\x07.tsv", 12),
        ("", 12),
        ("x" * 256, 12),
        ("counts.tsv", 0),
        ("counts.tsv", 2**53),
    ],
)
def test_start_refuses_before_asking_galaxy(connected, name, size):
    with responses.RequestsMock() as galaxy:
        with pytest.raises(ValueError, match="Nothing was sent to Galaxy"):
            start_file_upload_fn(name, size)
        assert len(galaxy.calls) == 0


def test_finish_checks_the_upload_then_adds_it_to_the_history(connected):
    with responses.RequestsMock() as galaxy:
        galaxy.head(f"{ROUTE}{SESSION}", headers={"Upload-Offset": "12", "Upload-Length": "12"})
        galaxy.post(
            FETCH,
            json={
                "outputs": [{"id": "d9", "name": "counts.tsv", "hid": 4}],
                "jobs": [{"id": "j9", "state": "new"}],
            },
        )
        result = finish_file_upload_fn("h1", SESSION, "counts.tsv")
        sent = json.loads(galaxy.calls[1].request.body)
    assert result.data["outputs"][0]["id"] == "d9"
    assert result.message == "Galaxy is adding counts.tsv to history h1 (1 job(s))."
    assert sent == {
        "history_id": "h1",
        "targets": [
            {
                "destination": {"type": "hdas"},
                "elements": [
                    {
                        "src": "files",
                        "ext": "auto",
                        "dbkey": "?",
                        "to_posix_lines": True,
                        "space_to_tab": False,
                        "name": "counts.tsv",
                    }
                ],
            }
        ],
        "files_0|file_data": {"session_id": SESSION, "name": "counts.tsv"},
        "auto_decompress": False,
    }


def test_finish_creates_nothing_from_a_partial_upload(connected):
    with responses.RequestsMock() as galaxy:
        galaxy.head(f"{ROUTE}{SESSION}", headers={"Upload-Offset": "5", "Upload-Length": "12"})
        with pytest.raises(ValueError, match="Galaxy has 5 of 12 bytes"):
            finish_file_upload_fn("h1", SESSION, "counts.tsv")
        assert [c.request.method for c in galaxy.calls] == ["HEAD"]


def test_finish_says_when_galaxy_no_longer_has_the_upload(connected):
    with responses.RequestsMock() as galaxy:
        galaxy.head(f"{ROUTE}{SESSION}", status=404)
        with pytest.raises(ValueError, match="no upload with this session_id"):
            finish_file_upload_fn("h1", SESSION, "counts.tsv")


def test_finish_passes_on_galaxys_reason(connected):
    with responses.RequestsMock() as galaxy:
        galaxy.head(f"{ROUTE}{SESSION}", headers={"Upload-Offset": "12", "Upload-Length": "12"})
        galaxy.post(
            FETCH, status=403, json={"err_msg": "History is not owned by user", "err_code": 403002}
        )
        with pytest.raises(
            ValueError,
            match=r"\(HTTP 403\): History is not owned by user\. The upload is still there",
        ):
            finish_file_upload_fn("h1", SESSION, "counts.tsv")


@pytest.mark.parametrize("session_id", ["../../histories", f"{SESSION}?x=1", "", "a/b"])
def test_finish_refuses_a_session_id_that_could_address_something_else(connected, session_id):
    with responses.RequestsMock() as galaxy:
        with pytest.raises(ValueError, match="Nothing was sent to Galaxy"):
            finish_file_upload_fn("h1", session_id, "counts.tsv")
        assert len(galaxy.calls) == 0
