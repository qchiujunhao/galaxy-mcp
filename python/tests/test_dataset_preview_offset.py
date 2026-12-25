"""get_dataset_details with offset: a byte range of /display, cut to whole lines."""

from unittest.mock import patch

import pytest
import responses

from galaxy_mcp.server import PREVIEW_WINDOW_BYTES

from .test_helpers import galaxy_state, get_dataset_details_fn

DISPLAY = "http://localhost:8080/api/datasets/dataset123/display"
TWELVE = b"".join(b"line%d\n" % n for n in range(1, 13))


@pytest.fixture
def connected(mock_galaxy_instance):
    mock_galaxy_instance.datasets.show_dataset.return_value = {
        "id": "dataset123",
        "name": "big.txt",
        "state": "ok",
    }
    with patch.dict(galaxy_state, {"connected": True, "gi": mock_galaxy_instance}):
        yield mock_galaxy_instance


def serve(mock, content: bytes, offset: int, size: int):
    """What Galaxy answers a range from offset: the bytes up to the end of the file."""
    mock.get(
        DISPLAY,
        body=content,
        status=206,
        headers={"Content-Range": f"bytes {offset}-{offset + len(content) - 1}/{size}"},
    )


def test_reads_whole_lines_from_the_offset(connected):
    with responses.RequestsMock() as mock:
        serve(mock, TWELVE[6:], 6, len(TWELVE))
        result = get_dataset_details_fn("dataset123", preview_lines=3, offset=6)
        sent = mock.calls[0].request.headers

    assert sent["Range"] == f"bytes=6-{6 + PREVIEW_WINDOW_BYTES}"
    assert sent["Accept-Encoding"] == "identity"
    assert sent["x-api-key"] == "test_key"
    assert result.data["preview"] == {
        "lines": "line2\nline3\nline4",
        "preview_lines": 3,
        "next_offset": 24,
    }
    connected.make_get_request.assert_not_called()


def test_the_last_lines_have_no_next_offset(connected):
    with responses.RequestsMock() as mock:
        serve(mock, b"line11\nline12", 0, 13)
        preview = get_dataset_details_fn("dataset123", preview_lines=10, offset=0).data["preview"]

    assert preview == {"lines": "line11\nline12", "preview_lines": 2, "next_offset": None}


def test_a_line_cut_by_the_window_is_left_for_the_next_read(connected):
    row = b"x" * 99 + b"\n"
    content = row * 1000
    with responses.RequestsMock() as mock:
        serve(mock, content[: PREVIEW_WINDOW_BYTES + 1], 0, len(content))
        preview = get_dataset_details_fn("dataset123", preview_lines=5000, offset=0).data["preview"]

    whole = PREVIEW_WINDOW_BYTES // len(row)
    assert preview["preview_lines"] == whole
    assert preview["next_offset"] == whole * len(row)
    assert preview["lines"] == "\n".join(["x" * 99] * whole)


def test_a_line_longer_than_the_window_is_cut_on_a_character(connected):
    # "a" then two-byte characters: the window ends inside one, which is left out.
    content = b"a" + "é".encode() * PREVIEW_WINDOW_BYTES
    with responses.RequestsMock() as mock:
        serve(mock, content[: PREVIEW_WINDOW_BYTES + 1], 0, len(content))
        preview = get_dataset_details_fn("dataset123", offset=0).data["preview"]

    assert preview["preview_lines"] == 1
    assert preview["next_offset"] == PREVIEW_WINDOW_BYTES - 1
    assert preview["lines"] == "a" + "é" * (PREVIEW_WINDOW_BYTES // 2 - 1)


def test_an_offset_past_the_end_says_how_big_the_dataset_is(connected):
    with responses.RequestsMock() as mock:
        mock.get(DISPLAY, status=416, headers={"Content-Range": "bytes */156"}, body="<html/>")
        result = get_dataset_details_fn("dataset123", offset=156)

    assert result.success is True
    assert result.data["preview"] == {
        "error": "Preview unavailable: offset 156 is at or past the end of the dataset (156 bytes)",
        "lines": None,
    }


def test_bytes_that_are_not_utf8_are_not_returned(connected):
    with responses.RequestsMock() as mock:
        serve(mock, b"\x1f\x8b\x08\x00\x00\n", 0, 5000)
        preview = get_dataset_details_fn("dataset123", offset=0).data["preview"]

    assert preview == {
        "error": "Preview unavailable: the bytes from offset 0 are not UTF-8 text; "
        "offset reads uncompressed text datasets only",
        "lines": None,
    }


def test_a_reply_that_ignored_the_range_is_not_read(connected):
    with responses.RequestsMock() as mock:
        mock.get(DISPLAY, body=TWELVE, status=200)
        preview = get_dataset_details_fn("dataset123", offset=0).data["preview"]

    assert (
        preview["error"] == "Preview unavailable: Galaxy answered the range request with HTTP 200"
    )


@pytest.mark.parametrize(
    ("arguments", "refusal"),
    [
        ({"offset": -1}, "offset must be 0 or greater (got -1)"),
        (
            {"offset": 0, "preview_lines": 0},
            "preview_lines must be at least 1 when offset is given (got 0)",
        ),
    ],
)
def test_bad_arguments_are_refused_before_anything_is_sent(connected, arguments, refusal):
    with pytest.raises(ValueError) as refused:
        get_dataset_details_fn("dataset123", **arguments)

    assert str(refused.value) == refusal
    connected.datasets.show_dataset.assert_not_called()


def test_no_offset_still_takes_the_peek(connected):
    connected.make_get_request.return_value.json.return_value = {"item_data": "a\nb"}
    preview = get_dataset_details_fn("dataset123").data["preview"]

    assert "next_offset" not in preview
    connected.make_get_request.assert_called_once_with(
        "http://localhost:8080/api/datasets/dataset123/get_content_as_text"
    )
