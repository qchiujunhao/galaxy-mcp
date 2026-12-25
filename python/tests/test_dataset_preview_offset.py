"""get_dataset_details with offset: a byte range of /display, cut to whole lines."""

from typing import Any
from unittest.mock import patch

import pytest
import responses

from galaxy_mcp.server import OUTPUT_BUDGET_BYTES, _serialized_size

from .test_helpers import galaxy_state, get_dataset_details_fn

DISPLAY = "http://localhost:8080/api/datasets/dataset123/display"
TWELVE = b"".join(b"line%d\n" % n for n in range(1, 13))


@pytest.fixture
def galaxy(mock_galaxy_instance):
    """Galaxy holding one ok dataset whose record says `size` bytes."""

    def holding(size: int, **extra: Any):
        mock_galaxy_instance.datasets.show_dataset.return_value = {
            "id": "dataset123",
            "name": "big.txt",
            "state": "ok",
            "file_size": size,
            **extra,
        }
        return mock_galaxy_instance

    with patch.dict(galaxy_state, {"connected": True, "gi": mock_galaxy_instance}):
        yield holding


def serving(mock, content: bytes) -> None:
    """Galaxy's /display for a file holding content: the range asked for, cut to the file."""

    def reply(request):
        first, last = map(int, request.headers["Range"].removeprefix("bytes=").split("-"))
        part = content[first : last + 1]
        headers = {"Content-Range": f"bytes {first}-{first + len(part) - 1}/{len(content)}"}
        return 206, headers, part

    mock.add_callback("GET", DISPLAY, callback=reply)


def budget_asked(mock, offset: int) -> int:
    """How many bytes past offset the read asked for, which is its budget for the text."""
    return int(mock.calls[0].request.headers["Range"].rpartition("-")[2]) - offset


def test_reads_whole_lines_from_the_offset(galaxy):
    gi = galaxy(len(TWELVE))
    with responses.RequestsMock() as mock:
        serving(mock, TWELVE)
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
        "invalid_utf8_replaced": False,
    }
    gi.make_get_request.assert_not_called()


def test_the_last_lines_have_no_next_offset(galaxy):
    galaxy(13)
    with responses.RequestsMock() as mock:
        serving(mock, b"line11\nline12")
        preview = get_dataset_details_fn("dataset123", preview_lines=10, offset=0).data["preview"]

    assert preview == {
        "lines": "line11\nline12",
        "preview_lines": 2,
        "next_offset": None,
        "line_cut": False,
        "invalid_utf8_replaced": False,
    }


def test_the_reply_not_the_record_says_where_the_file_ends(galaxy):
    # The record says 100 bytes; the file is 13, and Galaxy cuts the range to it.
    galaxy(100)
    with responses.RequestsMock() as mock:
        serving(mock, b"line11\nline12")
        preview = get_dataset_details_fn("dataset123", offset=0).data["preview"]

    assert preview["next_offset"] is None
    assert preview["lines"] == "line11\nline12"


def test_lines_past_the_budget_are_left_for_the_next_read(galaxy):
    # 100 bytes a row, 102 in the JSON result: the tab and the newline are two each there.
    row = b"000000\t" + b"x" * 92 + b"\n"
    content = row * 1000
    galaxy(len(content))
    with responses.RequestsMock() as mock:
        serving(mock, content)
        result = get_dataset_details_fn("dataset123", preview_lines=5000, offset=0)
        budget = budget_asked(mock, 0)

    preview = result.data["preview"]
    whole = budget // 102
    assert preview["preview_lines"] == whole
    assert preview["line_cut"] is False
    assert preview["next_offset"] == whole * len(row)
    assert preview["lines"] == "\n".join(["000000\t" + "x" * 92] * whole)
    assert _serialized_size(result) <= OUTPUT_BUDGET_BYTES


def test_a_large_record_leaves_less_room_for_the_text(galaxy):
    content = (b"x" * 99 + b"\n") * 1000
    galaxy(len(content))
    with responses.RequestsMock() as mock:
        serving(mock, content)
        small = get_dataset_details_fn("dataset123", preview_lines=5000, offset=0)
        roomy = budget_asked(mock, 0)
    # A VCF's sample names travel in the record, beside the text.
    galaxy(len(content), metadata_sample_names=[f"sample_{n:05d}" for n in range(2500)])
    with responses.RequestsMock() as mock:
        serving(mock, content)
        large = get_dataset_details_fn("dataset123", preview_lines=5000, offset=0)
        tight = budget_asked(mock, 0)

    assert tight < roomy - 30_000
    assert large.data["preview"]["preview_lines"] < small.data["preview"]["preview_lines"]
    assert _serialized_size(small) <= OUTPUT_BUDGET_BYTES
    assert _serialized_size(large) <= OUTPUT_BUDGET_BYTES


def test_a_record_that_fills_the_result_leaves_no_room(galaxy):
    galaxy(len(TWELVE), metadata_sample_names=["s" * 100] * 600)
    with responses.RequestsMock():
        preview = get_dataset_details_fn("dataset123", offset=0).data["preview"]

    assert preview == {
        "error": "Preview unavailable: the dataset record leaves no room in the result for "
        "its content",
        "lines": None,
    }


def test_control_characters_count_as_their_json_escapes(galaxy):
    # A control character is six characters in the result (\u0001), so a line of them
    # fills the budget six times sooner than a line of letters.
    content = b"\x01" * 50_000 + b"\n" + b"y" * 10
    galaxy(len(content))
    with responses.RequestsMock() as mock:
        serving(mock, content)
        preview = get_dataset_details_fn("dataset123", offset=0).data["preview"]
        budget = budget_asked(mock, 0)

    assert preview["lines"] == "\x01" * (budget // 6)
    assert preview["next_offset"] == budget // 6


def test_a_line_over_the_budget_is_cut_on_a_character(galaxy):
    # "a" then two-byte characters: the budget ends inside one, which is left out.
    content = b"a" + "é".encode() * 50_000
    galaxy(len(content))
    with responses.RequestsMock() as mock:
        serving(mock, content)
        preview = get_dataset_details_fn("dataset123", offset=0).data["preview"]
        budget = budget_asked(mock, 0)

    # Past ASCII a byte of a cut line counts three, as the U+FFFD it may stand for; the cut
    # then steps back to the start of the character it would split.
    fit = 1 + (budget - 1) // 3
    kept = fit if fit % 2 else fit - 1
    assert preview["preview_lines"] == 1
    assert preview["line_cut"] is True
    assert preview["next_offset"] == kept
    assert preview["lines"] == "a" + "é" * ((kept - 1) // 2)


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


def test_a_reply_shorter_than_its_range_is_read_to_its_end(galaxy):
    # Ten bytes and no newline, from a file the reply says is 5000 bytes long.
    galaxy(5000)
    with responses.RequestsMock() as mock:
        mock.get(
            DISPLAY, body=b"abcdefghij", status=206, headers={"Content-Range": "bytes 0-9/5000"}
        )
        preview = get_dataset_details_fn("dataset123", offset=0).data["preview"]

    assert preview == {
        "lines": "abcdefghij",
        "preview_lines": 1,
        "next_offset": 10,
        "line_cut": True,
        "invalid_utf8_replaced": False,
    }


@pytest.mark.parametrize("headers", [{}, {"Content-Range": "bytes 0-2/*"}])
def test_a_reply_that_does_not_give_the_size_is_an_error(galaxy, headers):
    galaxy(5000)
    with responses.RequestsMock() as mock:
        mock.get(DISPLAY, body=b"abc", status=206, headers=headers)
        preview = get_dataset_details_fn("dataset123", offset=0).data["preview"]

    assert preview == {
        "error": "Preview unavailable: Galaxy's range reply does not give the dataset's size "
        "in Content-Range",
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


def test_binary_data_is_not_returned(galaxy):
    # A gzip header: compressed data holds NUL bytes, which text does not.
    galaxy(5000)
    with responses.RequestsMock() as mock:
        serving(mock, b"\x1f\x8b\x08\x00\x00\n" + b"x" * 4994)
        preview = get_dataset_details_fn("dataset123", offset=0).data["preview"]

    assert preview == {
        "error": "Preview unavailable: the bytes from offset 0 hold a NUL byte: this is binary "
        "data, as in a compressed or non-text dataset, and offset reads text only",
        "lines": None,
    }


def test_a_nul_past_the_page_leaves_the_page_alone(galaxy):
    content = TWELVE + b"\x00tail"
    galaxy(len(content))
    with responses.RequestsMock() as mock:
        serving(mock, content)
        preview = get_dataset_details_fn("dataset123", preview_lines=3, offset=0).data["preview"]

    assert preview["lines"] == "line1\nline2\nline3"
    assert preview["next_offset"] == 18


def test_a_byte_that_is_not_utf8_is_replaced_and_said(galaxy):
    # A Latin-1 letter in a table: shown as U+FFFD, and the page goes on to the next.
    content = b"caf\xe9\t1\nbar\t2\nbaz\t3\n"
    galaxy(len(content))
    with responses.RequestsMock() as mock:
        serving(mock, content)
        preview = get_dataset_details_fn("dataset123", preview_lines=2, offset=0).data["preview"]

    assert preview == {
        "lines": "caf\ufffd\t1\nbar\t2",
        "preview_lines": 2,
        "next_offset": 13,
        "line_cut": False,
        "invalid_utf8_replaced": True,
    }


def test_an_offset_inside_a_character_shows_its_rest_as_replaced(galaxy):
    # Offset 2 is the second byte of "é", which is shown as U+FFFD rather than dropped.
    content = "té\ntoo\n".encode()
    galaxy(len(content))
    with responses.RequestsMock() as mock:
        serving(mock, content)
        preview = get_dataset_details_fn("dataset123", offset=2).data["preview"]

    assert preview == {
        "lines": "\ufffd\ntoo",
        "preview_lines": 2,
        "next_offset": None,
        "line_cut": False,
        "invalid_utf8_replaced": True,
    }


def test_a_page_that_starts_with_a_latin1_byte_keeps_it(galaxy):
    # A cp1252 degree sign (0xB0) at the start of the file: shown as U+FFFD, never dropped.
    content = b"\xb0C\tok\n"
    galaxy(len(content))
    with responses.RequestsMock() as mock:
        serving(mock, content)
        preview = get_dataset_details_fn("dataset123", offset=0).data["preview"]

    assert preview["lines"] == "\ufffdC\tok"
    assert preview["invalid_utf8_replaced"] is True


def test_a_redirect_is_not_followed(galaxy):
    galaxy(len(TWELVE))
    with responses.RequestsMock() as mock:
        mock.get(DISPLAY, status=302, headers={"Location": "https://objects.example/x?sig=1"})
        preview = get_dataset_details_fn("dataset123", offset=0).data["preview"]

    assert preview["error"] == (
        "Preview unavailable: Galaxy answered 302 and redirects are not followed; "
        "Galaxy redirected to https://objects.example/x -- check GALAXY_URL"
    )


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
        (
            {"offset": 0, "include_preview": False},
            "offset reads into the preview, so it needs include_preview",
        ),
    ],
)
def test_bad_arguments_are_refused_before_anything_is_sent(galaxy, arguments, refusal):
    gi = galaxy(len(TWELVE))
    with pytest.raises(ValueError) as refused:
        get_dataset_details_fn("dataset123", **arguments)

    assert str(refused.value) == refusal
    gi.datasets.show_dataset.assert_not_called()


def test_a_dataset_not_ok_says_why_there_is_no_page(galaxy):
    gi = galaxy(len(TWELVE))
    gi.datasets.show_dataset.return_value["state"] = "running"
    with responses.RequestsMock():
        preview = get_dataset_details_fn("dataset123", offset=0).data["preview"]

    assert preview == {
        "lines": None,
        "error": "No preview: the dataset is in the 'running' state, not 'ok'",
    }


def test_no_offset_still_takes_the_peek(galaxy):
    gi = galaxy(len(TWELVE))
    gi.make_get_request.return_value.json.return_value = {"item_data": "a\nb"}
    preview = get_dataset_details_fn("dataset123").data["preview"]

    assert "next_offset" not in preview
    gi.make_get_request.assert_called_once_with(
        "http://localhost:8080/api/datasets/dataset123/get_content_as_text"
    )
