"""get_dataset_details with offset: a byte range of /display, cut to whole lines."""

from unittest.mock import patch

import pytest
import responses

from galaxy_mcp.server import PREVIEW_OFFSET_BUDGET

from .test_helpers import galaxy_state, get_dataset_details_fn

DISPLAY = "http://localhost:8080/api/datasets/dataset123/display"
TWELVE = b"".join(b"line%d\n" % n for n in range(1, 13))


@pytest.fixture
def galaxy(mock_galaxy_instance):
    """Galaxy holding one ok dataset of `size` bytes; the test serves its /display."""

    def holding(size: int):
        mock_galaxy_instance.datasets.show_dataset.return_value = {
            "id": "dataset123",
            "name": "big.txt",
            "state": "ok",
            "file_size": size,
        }
        return mock_galaxy_instance

    with patch.dict(galaxy_state, {"connected": True, "gi": mock_galaxy_instance}):
        yield holding


def serve(mock, content: bytes, offset: int, size: int):
    """What Galaxy answers a range from offset: the bytes asked for, up to the end of the file."""
    mock.get(
        DISPLAY,
        body=content,
        status=206,
        headers={"Content-Range": f"bytes {offset}-{offset + len(content) - 1}/{size}"},
    )


def test_reads_whole_lines_from_the_offset(galaxy):
    gi = galaxy(len(TWELVE))
    with responses.RequestsMock() as mock:
        serve(mock, TWELVE[6:], 6, len(TWELVE))
        result = get_dataset_details_fn("dataset123", preview_lines=3, offset=6)
        sent = mock.calls[0].request.headers

    # The range ends at the last byte: Galaxy before 26.1.2 refuses one that runs past it.
    assert sent["Range"] == f"bytes=6-{len(TWELVE) - 1}"
    assert sent["Accept-Encoding"] == "identity"
    assert sent["x-api-key"] == "test_key"
    assert result.data["preview"] == {
        "lines": "line2\nline3\nline4",
        "preview_lines": 3,
        "next_offset": 24,
        "line_cut": False,
    }
    gi.make_get_request.assert_not_called()


def test_the_last_lines_have_no_next_offset(galaxy):
    galaxy(13)
    with responses.RequestsMock() as mock:
        serve(mock, b"line11\nline12", 0, 13)
        preview = get_dataset_details_fn("dataset123", preview_lines=10, offset=0).data["preview"]

    assert preview == {
        "lines": "line11\nline12",
        "preview_lines": 2,
        "next_offset": None,
        "line_cut": False,
    }


def test_the_reply_not_the_record_says_where_the_file_ends(galaxy):
    # The record says 100 bytes; the file is 13, and Galaxy cuts the range to it.
    galaxy(100)
    with responses.RequestsMock() as mock:
        serve(mock, b"line11\nline12", 0, 13)
        preview = get_dataset_details_fn("dataset123", offset=0).data["preview"]

    assert preview == {
        "lines": "line11\nline12",
        "preview_lines": 2,
        "next_offset": None,
        "line_cut": False,
    }


def test_lines_past_the_budget_are_left_for_the_next_read(galaxy):
    # 100 bytes a row, 102 in the JSON result: the tab and the newline are two each there.
    row = b"000000\t" + b"x" * 92 + b"\n"
    content = row * 1000
    galaxy(len(content))
    with responses.RequestsMock() as mock:
        serve(mock, content[: PREVIEW_OFFSET_BUDGET + 1], 0, len(content))
        preview = get_dataset_details_fn("dataset123", preview_lines=5000, offset=0).data["preview"]
        sent = mock.calls[0].request.headers

    assert sent["Range"] == f"bytes=0-{PREVIEW_OFFSET_BUDGET}"
    whole = PREVIEW_OFFSET_BUDGET // 102
    assert preview["preview_lines"] == whole
    assert preview["line_cut"] is False
    assert preview["next_offset"] == whole * len(row)
    assert preview["lines"] == "\n".join(["000000\t" + "x" * 92] * whole)


def test_control_characters_count_as_their_json_escapes(galaxy):
    # A NUL is six characters in the result (\u0000), so a line of them fills the budget
    # six times sooner than a line of letters.
    content = b"\x00" * 10_000 + b"\n" + b"y" * 10
    galaxy(len(content))
    with responses.RequestsMock() as mock:
        serve(mock, content, 0, len(content))
        preview = get_dataset_details_fn("dataset123", offset=0).data["preview"]

    assert preview["lines"] == "\x00" * (PREVIEW_OFFSET_BUDGET // 6)
    assert preview["next_offset"] == PREVIEW_OFFSET_BUDGET // 6


def test_a_line_over_the_budget_is_cut_on_a_character(galaxy):
    # "a" then two-byte characters: the budget ends inside one, which is left out.
    content = b"a" + "é".encode() * PREVIEW_OFFSET_BUDGET
    galaxy(len(content))
    with responses.RequestsMock() as mock:
        serve(mock, content[: PREVIEW_OFFSET_BUDGET + 1], 0, len(content))
        preview = get_dataset_details_fn("dataset123", offset=0).data["preview"]

    assert preview["preview_lines"] == 1
    assert preview["line_cut"] is True
    assert preview["next_offset"] == PREVIEW_OFFSET_BUDGET - 1
    assert preview["lines"] == "a" + "é" * (PREVIEW_OFFSET_BUDGET // 2 - 1)


@pytest.mark.parametrize(("size", "offset"), [(156, 156), (0, 0)])
def test_an_offset_at_or_past_the_end_is_not_sent(galaxy, size, offset):
    galaxy(size)
    with responses.RequestsMock():
        result = get_dataset_details_fn("dataset123", offset=offset)

    assert result.success is True
    assert result.data["preview"] == {
        "error": f"Preview unavailable: offset {offset} is at or past the end of the dataset "
        f"({size} bytes)",
        "lines": None,
    }


def test_a_read_that_moves_nowhere_is_an_error(galaxy):
    # A next_offset equal to the offset would send a caller round in a loop.
    galaxy(5000)
    with responses.RequestsMock() as mock:
        mock.get(DISPLAY, body=b"", status=206, headers={"Content-Range": "bytes 0-2/5000"})
        preview = get_dataset_details_fn("dataset123", offset=0).data["preview"]

    assert preview == {
        "error": "Preview unavailable: nothing could be read from offset 0",
        "lines": None,
    }


def test_bytes_that_are_not_utf8_are_not_returned(galaxy):
    galaxy(5000)
    with responses.RequestsMock() as mock:
        serve(mock, b"\x1f\x8b\x08\x00\x00\n", 0, 5000)
        preview = get_dataset_details_fn("dataset123", offset=0).data["preview"]

    assert preview == {
        "error": "Preview unavailable: the bytes from offset 0 are not UTF-8 text; "
        "offset reads uncompressed text datasets only",
        "lines": None,
    }


def test_a_reply_that_ignored_the_range_is_not_read(galaxy):
    galaxy(len(TWELVE))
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
def test_bad_arguments_are_refused_before_anything_is_sent(galaxy, arguments, refusal):
    gi = galaxy(len(TWELVE))
    with pytest.raises(ValueError) as refused:
        get_dataset_details_fn("dataset123", **arguments)

    assert str(refused.value) == refusal
    gi.datasets.show_dataset.assert_not_called()


def test_no_offset_still_takes_the_peek(galaxy):
    gi = galaxy(len(TWELVE))
    gi.make_get_request.return_value.json.return_value = {"item_data": "a\nb"}
    preview = get_dataset_details_fn("dataset123").data["preview"]

    assert "next_offset" not in preview
    gi.make_get_request.assert_called_once_with(
        "http://localhost:8080/api/datasets/dataset123/get_content_as_text"
    )
