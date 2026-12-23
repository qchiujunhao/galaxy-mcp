"""read_dataset_report: a window of a dataset's text and, when asked, a picture a model can see.

The golden envelopes pin the answer against the other server; these pin what the envelope
cannot show: the pictures themselves, and the request that fetches the bytes.
"""

from __future__ import annotations

import base64
import gzip
import io
import json
from unittest.mock import Mock

import pytest
import requests
from fastmcp import Client
from mcp.types import ImageContent, TextContent
from PIL import Image

from galaxy_mcp import server
from galaxy_mcp.dataset_report import (
    IMAGE_BYTES,
    IMAGE_EDGE,
    MAX_DATASET_BYTES,
    RESULT_BUDGET,
    TEXT_CUT,
    read_report,
    window,
    wire_length,
)

from . import report_samples
from .test_helpers import read_dataset_report_fn


def read(raw: bytes, extension: str, *, max_chars: int = 20000, **over):
    """read_report and a window of max_chars, with HTML known by its extension alone."""
    request = {"page": 1, "offset": 0, "include_image": False, **over}
    report, picture = read_report(
        raw, extension, image_index=0, is_html=lambda: extension == "html", **request
    )
    return window(report, request["offset"], max_chars, lambda _: 0), picture


def opened(data: bytes) -> Image.Image:
    return Image.open(io.BytesIO(data))


class TestPdf:
    two_pages = report_samples.pdf(["Quality report", "Mapping rate 97 percent"])

    def test_reads_one_pages_text_and_counts_the_pages(self):
        window, picture = read(self.two_pages, "pdf")
        assert window["text"] == "Quality report"
        assert (window["page"], window["page_count"], window["next_page"]) == (1, 2, 2)
        assert picture is None

    def test_draws_the_page_and_its_figure_within_the_limits(self):
        window, picture = read(self.two_pages, "pdf", page=2, include_image=True)
        assert window["image_returned"] is True
        assert len(picture.data) <= IMAGE_BYTES
        image = opened(picture.data).convert("RGB")
        assert max(image.size) <= IMAGE_EDGE

        # The red box and the blue line, each where the page puts it and in its own colour, so
        # a swap of the red and blue channels would show.
        def near(point_x: float, point_y: float) -> list[tuple[int, int, int]]:
            x = round(point_x / 612 * image.width)
            y = round((792 - point_y) / 792 * image.height)
            return [image.getpixel((x + dx, y + dy)) for dx in range(-2, 3) for dy in range(-2, 3)]

        assert all(r > 150 and g < 100 and b < 100 for r, g, b in near(175, 440))
        assert any(b > 150 and r < 100 and g < 100 for r, g, b in near(186, 575))

    def test_keeps_a_dense_page_legible_when_it_has_to_shrink(self):
        _, picture = read(report_samples.paper_pdf(), "pdf", include_image=True)
        assert len(picture.data) <= IMAGE_BYTES
        assert max(opened(picture.data).size) >= 600

    def test_refuses_a_page_past_the_end_and_bytes_that_are_not_a_pdf(self):
        with pytest.raises(ValueError, match="page 3 is past the end: this PDF has 2 pages."):
            read(self.two_pages, "pdf", page=3)
        with pytest.raises(ValueError, match="could not be opened as a PDF"):
            read(b"<html>", "pdf")


class TestHtml:
    page = report_samples.fastqc_html(report_samples.png(4, 3)).encode()

    def test_reads_the_visible_text_and_lists_the_figures(self):
        window, _ = read(self.page, "html")
        assert window["text"].startswith("# FastQC Report")
        assert "\nTotal Sequences\t1000\n" in window["text"]
        assert "var hidden" not in window["text"]
        assert "not shown" not in window["text"]
        assert "Fish & chips" in window["text"]
        assert window["figures"] == [
            {"index": 0, "label": "Per base quality graph", "available": True},
            {"index": 1, "label": "Logo", "available": False},
        ]

    def test_reads_each_table_row_as_one_line_and_folds_source_whitespace(self):
        page = (
            b"<p>General\n      statistics</p><table>\n <tr>\n  <td>A</td>\n  <td>97%</td>\n"
            b" </tr>\n <tr><td><div>B</div><p>two</p></td><td>1</td></tr>\n</table>"
        )
        window, _ = read(page, "html")
        assert window["text"] == "General statistics\n\nA\t97%\nB two\t1"

    def test_keeps_the_whitespace_of_preformatted_text(self):
        page = (
            b"<p>Counts</p>\n<pre>\ngene\tcount\nBRCA1\t  12\n\n\nTP53\t7\n</pre>"
            b"<p>after   this</p><textarea>a  b</textarea>"
        )
        window, _ = read(page, "html")
        table = "gene\tcount\nBRCA1\t  12\n\n\nTP53\t7\n"
        assert window["text"] == f"Counts\n\n{table}\n\nafter this\na  b"

    def test_folds_the_whitespace_of_a_figures_alt_text(self):
        page = b'<p>Plots</p><img alt="Per base\n      sequence   quality " src="plot.png">'
        window, _ = read(page, "html")
        assert window["figures"] == [
            {"index": 0, "label": "Per base sequence quality", "available": False}
        ]
        assert window["text"] == "Plots\n[Figure 0: Per base sequence quality]"

    def test_reads_the_body_after_a_head_left_open(self):
        window, _ = read(b"<html><head><title>T</title><body><p>Visible</p></body></html>", "html")
        assert window["text"] == "Visible"

    def test_returns_the_embedded_figure_asked_for(self):
        _, picture = read(self.page, "html", include_image=True)
        assert picture.mime_type == "image/png"
        assert opened(picture.data).size == (4, 3)


class TestPictures:
    def test_scales_a_large_png_down_and_compresses_it_under_the_limit(self):
        big = report_samples.png(2000, 1500, noisy=True)
        assert len(big) > IMAGE_BYTES
        window, picture = read(big, "png", include_image=True)
        assert window["kind"] == "image"
        assert len(picture.data) <= IMAGE_BYTES
        width, height = opened(picture.data).size
        assert width <= IMAGE_EDGE
        assert width / height == pytest.approx(2000 / 1500, abs=0.05)

    def test_keeps_the_levels_of_a_16_bit_grey_png(self):
        grey = Image.new("I;16", (3, 1))
        for x, level in enumerate((256, 16384, 32768)):
            grey.putpixel((x, 0), level)
        encoded = io.BytesIO()
        grey.save(encoded, format="PNG")
        _, picture = read(encoded.getvalue(), "png", include_image=True)
        shown = opened(picture.data).convert("L")
        assert [shown.getpixel((x, 0)) for x in range(3)] == [1, 64, 128]

    def test_sends_a_picture_without_colour_as_one_grey_channel(self):
        def encoded(image: Image.Image) -> bytes:
            out = io.BytesIO()
            image.save(out, format="PNG")
            return out.getvalue()

        grey = Image.linear_gradient("L").resize((64, 48)).convert("RGB")
        _, picture = read(encoded(grey), "png", include_image=True)
        assert (picture.mime_type, opened(picture.data).mode) == ("image/png", "L")
        assert opened(picture.data).tobytes() == grey.convert("L").tobytes()
        _, picture = read(report_samples.png(64, 48), "png", include_image=True)
        assert opened(picture.data).mode == "RGBA"

    def test_passes_a_small_gif_through_and_refuses_a_large_one(self):
        gif = b"GIF89a" + bytes(40)
        _, picture = read(gif, "gif", include_image=True)
        assert (picture.mime_type, picture.data) == ("image/gif", gif)
        with pytest.raises(ValueError, match="Only PNG and JPEG images"):
            read(b"GIF89a" + bytes(IMAGE_BYTES), "gif")

    def test_asks_for_include_image_before_sending_one(self):
        window, picture = read(report_samples.png(8, 8), "png")
        assert picture is None
        assert window["limitations"] == ["Pass include_image to see the picture."]


class TestText:
    def test_reads_gzip_decompressed(self):
        window, _ = read(gzip.compress(b"@r1\nACGT\n"), "fastqsanger.gz")
        assert (window["kind"], window["text"]) == ("text", "@r1\nACGT\n")

    def test_keeps_what_comes_before_a_cut_inside_a_character(self):
        cut = MAX_DATASET_BYTES - 1
        data = b"a" * cut + "µ more".encode()
        window, _ = read(gzip.compress(data), "tabular.gz", max_chars=10, offset=cut - 5)
        assert window["text"] == "aaaaa"
        assert window["total_characters"] == cut
        assert window["limitations"] == [
            f"Only the first {MAX_DATASET_BYTES} bytes of the decompressed content were read."
        ]

    def test_pages_through_a_table_by_characters(self):
        table = "a\tα𝛃\nb\t𝛃𝛃\n".encode()
        first, _ = read(table, "tabular", max_chars=4)
        assert (first["text"], first["total_characters"], first["next_offset"]) == ("a\tα𝛃", 10, 4)
        rest, _ = read(table, "tabular", offset=4, max_chars=4)
        assert (rest["text"], rest["next_offset"]) == ("\nb\t𝛃", 8)

    def test_reads_latin1_tables_with_replacement_characters(self):
        window, _ = read("gène\t1\n".encode("latin-1"), "tabular")
        assert window["text"] == "g\ufffdne\t1\n"
        assert window["limitations"] == [
            "The text is not valid UTF-8; replacement characters may hide some of it."
        ]

    def test_reads_a_coloured_log_without_its_escape_codes(self):
        log = b"\x1b[1;31mERROR\x1b[0m failed\x0cpage two\n\x1b7done\n"
        window, _ = read(log, "txt")
        assert window["text"] == "ERROR failed\x0cpage two\ndone\n"

    def test_refuses_binary_content(self):
        with pytest.raises(ValueError, match="This dataset is binary"):
            read(b"BAM\x01\x00\x00", "bam")


@pytest.fixture
def galaxy(monkeypatch):
    """A connected Galaxy holding one PNG dataset."""
    gi = Mock()
    gi.url = "https://galaxy.example/api"
    gi.datasets.show_dataset.return_value = {
        "id": "d1",
        "name": "plot.png",
        "state": "ok",
        "file_ext": "png",
        "file_size": 100,
    }
    gi.make_get_request.return_value = Mock(content=report_samples.png(4, 3), status_code=200)
    monkeypatch.setattr(server, "ensure_connected", lambda: {"gi": gi})
    monkeypatch.setattr(server, "_DATATYPES_MAPPING_CACHE", {})
    return gi


@pytest.mark.parametrize("extension", ["ludwig_report.html", "immuneml_receptors.html", "hocr"])
def test_a_datatype_built_on_html_is_read_as_html(galaxy, extension):
    galaxy.datasets.show_dataset.return_value = {
        "name": "model.html",
        "state": "ok",
        "file_ext": extension,
        "file_size": 100,
    }
    page = b"<html><head><script>var x = 1;</script></head><body><p>accuracy 0.93</p></body></html>"
    galaxy.make_get_request.side_effect = lambda url, **_: (
        Mock(status_code=200, json=lambda: {"datatypes_mapping": report_samples.DATATYPES_MAPPING})
        if "/datatypes/" in url
        else Mock(status_code=200, content=page)
    )
    data = read_dataset_report_fn("d1").structured_content["data"]
    assert (data["kind"], data["text"]) == ("html", "accuracy 0.93")


def test_galaxys_datatype_classes_are_fetched_once_and_again_only_after_a_failure(galaxy):
    galaxy.base_url = "https://galaxy.example"
    galaxy.datasets.show_dataset.return_value = {
        "name": "page.hocr",
        "state": "ok",
        "file_ext": "hocr",
        "file_size": 100,
    }
    unavailable = requests.Response()
    unavailable.status_code = 503
    unavailable._content = b"<html><body>503 Service Unavailable</body></html>"
    mapping = Mock(
        status_code=200, json=lambda: {"datatypes_mapping": report_samples.DATATYPES_MAPPING}
    )
    answers = iter([unavailable, mapping])
    asked = []

    def reply(url, **_):
        if "/datatypes/" in url:
            asked.append(url)
            return next(answers)
        return Mock(status_code=200, content=b"<p>accuracy</p>")

    galaxy.make_get_request.side_effect = reply
    # Without the classes the datatype is not known to be HTML, so it is read as its markup.
    reads = [read_dataset_report_fn("d1").structured_content["data"] for _ in range(3)]
    assert [(data["kind"], data["text"]) for data in reads] == [
        ("text", "<p>accuracy</p>"),
        ("html", "accuracy"),
        ("html", "accuracy"),
    ]
    assert len(asked) == 2


def test_a_datatype_not_built_on_html_is_read_as_markup(galaxy):
    galaxy.datasets.show_dataset.return_value = {
        "name": "page.txt",
        "state": "ok",
        "file_ext": "txt",
        "file_size": 100,
    }
    galaxy.make_get_request.side_effect = lambda url, **_: (
        Mock(status_code=200, json=lambda: {"datatypes_mapping": report_samples.DATATYPES_MAPPING})
        if "/datatypes/" in url
        else Mock(status_code=200, content=b"<p>accuracy</p>")
    )
    data = read_dataset_report_fn("d1").structured_content["data"]
    assert (data["kind"], data["text"]) == ("text", "<p>accuracy</p>")


def test_the_tool_asks_for_the_stored_bytes_and_sends_the_picture_beside_the_envelope(galaxy):
    result = read_dataset_report_fn("d1", include_image=True)
    galaxy.make_get_request.assert_called_once_with(
        "https://galaxy.example/api/datasets/d1/display",
        params={"raw": "true"},
        allow_redirects=False,
    )
    text, image = result.content
    assert isinstance(text, TextContent)
    assert isinstance(image, ImageContent)
    assert image.mime_type == "image/png"
    assert opened(base64.b64decode(image.data)).size == (4, 3)
    assert image.data not in text.text
    assert result.structured_content["message"] == "Read image dataset 'plot.png', with a picture"


@pytest.mark.asyncio
async def test_the_picture_reaches_a_client_as_an_image_block(galaxy):
    async with Client(server.mcp, mode="legacy") as client:
        result = await client.call_tool_mcp(
            "read_dataset_report", {"dataset_id": "d1", "include_image": True}
        )
    assert [block.type for block in result.content] == ["text", "image"]


def test_a_redirect_is_refused_rather_than_read_as_the_dataset(galaxy):
    login = requests.Response()
    login.status_code = 302
    login.headers["Location"] = "https://galaxy.example/login"
    login._content = b"<html><body>Sign in</body></html>"
    galaxy.make_get_request.return_value = login
    with pytest.raises(ValueError, match="Galaxy answered 302 and redirects are not followed"):
        read_dataset_report_fn("d1")


def _report(figure: bytes, rows: str) -> bytes:
    encoded = base64.b64encode(figure).decode()
    return (
        f'<html><body><h1>Report</h1><img alt="Plot" src="data:image/png;base64,{encoded}">'
        f"<table>{rows}</table></body></html>"
    ).encode()


SMALL_FIGURE = report_samples.png(40, 30)
MULTIQC_ROWS = "".join(
    f"<tr><th>S{i}_R1</th><td>{i % 50}.{i % 10}%</td><td>{40 + i % 9}%</td>"
    f"<td>{i * 3 % 70}.{i % 10}</td><td>{i % 30}.1</td></tr>"
    for i in range(5000)
)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("body", "extension", "include_image"),
    [
        (_report(SMALL_FIGURE, "<tr><td>1</td><td>2</td></tr>" * 12500), "html", True),
        (_report(report_samples.png(2000, 1500, noisy=True), MULTIQC_ROWS), "html", True),
        (_report(SMALL_FIGURE, '<tr><td>"</td><td>\\</td></tr>' * 12500), "html", True),
        ("\U0001f9ec".encode() * 50000, "txt", False),
        (b'"quoted\\"\t' * 20000, "tabular", False),
        (report_samples.paper_pdf(), "pdf", True),
    ],
    ids=[
        "table_of_short_cells_and_a_small_figure",
        "multiqc_like_table_and_a_large_figure",
        "cells_json_escapes_heavily_and_a_small_figure",
        "characters_outside_the_basic_multilingual_plane",
        "text_json_escapes_heavily",
        "dense_pdf_page_and_its_picture",
    ],
)
async def test_a_whole_result_stays_within_what_a_client_takes(
    galaxy, body, extension, include_image
):
    galaxy.datasets.show_dataset.return_value = {
        "name": "report",
        "state": "ok",
        "file_ext": extension,
        "file_size": len(body),
    }
    galaxy.make_get_request.side_effect = lambda url, **_: (
        Mock(status_code=200, json=lambda: {"datatypes_mapping": {}})
        if "/datatypes/" in url
        else Mock(status_code=200, content=body)
    )
    arguments = {"dataset_id": "d1", "max_chars": 50000, "include_image": include_image}
    async with Client(server.mcp, mode="legacy") as client:
        result = await client.call_tool_mcp("read_dataset_report", arguments)
    assert not result.is_error
    assert [block.type for block in result.content] == (
        ["text", "image"] if include_image else ["text"]
    )
    # The whole result as the wire carries it, structured content and picture included, in
    # UTF-16 code units.
    size = wire_length(result.model_dump_json(by_alias=True, exclude_none=True))
    assert size <= RESULT_BUDGET
    data = json.loads(result.content[0].text)["data"]
    # The text moves on, and is as long as fits: all that was asked for or is left, or so much
    # that one character more would pass the budget.
    returned = data["characters_returned"]
    assert returned > 0
    assert (data["next_offset"] or data["total_characters"]) == returned
    if returned < min(50000, data["total_characters"]):
        assert size > RESULT_BUDGET - 50


def test_a_window_drops_figures_before_its_last_character():
    report = {
        "kind": "html",
        "text": "x" * 100,
        "page": 1,
        "page_count": 1,
        "next_page": None,
        "figures": [{"index": i, "label": "Figure", "available": False} for i in range(2)],
        "image_returned": False,
        "limitations": [],
    }
    # A figure costs more than half the budget, and each character a thousandth of it.
    data = window(
        report, 0, 50000, lambda data: 100_000 * len(data["figures"]) + 1000 * len(data["text"])
    )
    assert (len(data["figures"]), data["characters_returned"], data["next_offset"]) == (1, 48, 48)
    assert data["limitations"] == [
        TEXT_CUT,
        "Only the first 1 figures are listed, to keep the result within its size limit.",
    ]


@pytest.mark.parametrize("dataset_id", ["", ".", "../histories", "d1/display"])
def test_an_id_that_is_not_hex_is_refused_before_anything_is_sent(galaxy, dataset_id):
    with pytest.raises(ValueError, match="that is not a Galaxy id"):
        read_dataset_report_fn(dataset_id)
    galaxy.datasets.show_dataset.assert_not_called()
    galaxy.make_get_request.assert_not_called()
