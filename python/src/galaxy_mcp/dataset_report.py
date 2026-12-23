"""A dataset's bytes as text and pictures a model can read: the work behind read_dataset_report.

Nothing here reaches Galaxy. The other server does the same in dataset-report.ts, and the two
are held to one envelope by the golden cases, so a sentence or a rule changed here changes there.

What a model takes in is text and PNG, JPEG, GIF or WebP pictures, so every format ends as one
of those: HTML as its visible text plus a list of its figures, a PDF as one page's text and,
on request, that page drawn, a raster image as a picture fitted to IMAGE_BYTES.
"""

from __future__ import annotations

import base64
import binascii
import gzip
import io
import re
import threading
from collections.abc import Callable
from dataclasses import dataclass
from html.parser import HTMLParser
from typing import Any

import pypdfium2 as pdfium
from PIL import Image, ImageChops

MAX_DATASET_BYTES = 20_000_000
MAX_CHARS = 50_000
# A picture travels base64-encoded in the same tool result as the text, and clients cap a
# result near 150,000 characters: 75,000 bytes is 100,000 characters of base64.
IMAGE_BYTES = 75_000
# What a client takes in one tool result, in characters, base64 included.
RESULT_CHARS = 150_000
# What a result's JSON may take, as wire_length counts it: the rest is left for the message
# around it, and the name of the Galaxy that answered when there are several.
RESULT_BUDGET = RESULT_CHARS - 2_000
# The longest side a model looks at; anything larger is scaled down before it sees it.
IMAGE_EDGE = 1568
MAX_FIGURES = 100
JPEG_QUALITIES = (85, 70, 55, 40)

# Formats whose bytes are text even where they are not valid UTF-8 (a table written in
# Latin-1, say), so they are read with replacement characters instead of refused.
LENIENT_TEXT = {"txt", "tabular", "csv", "tsv"}
IMAGE_FORMATS = {"png", "jpg", "jpeg", "gif", "webp", "bmp", "tif", "tiff"}

VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param"}
VOID |= {"source", "track", "wbr"}
HIDDEN = {"head", "script", "style", "noscript", "iframe", "object", "embed", "form", "template"}
HIDDEN |= {"svg", "math", "canvas", "audio", "video"}
BLOCKS = {"div", "p", "section", "article", "header", "footer", "ul", "ol", "li", "dl", "dt"}
BLOCKS |= {"dd", "blockquote", "pre", "table", "caption", "tr", "br", "hr"}
BLOCKS |= {f"h{level}" for level in range(1, 7)}
# Elements whose text a browser shows with its whitespace as it is.
PREFORMATTED = {"pre", "textarea"}
# Which open elements a start tag closes when their end tag was left out, as htmlparser2
# (the TypeScript server's parser) closes them.
_PARAGRAPH = {"p"}
_HEADINGS = {"h1", "h2", "h3", "h4", "h5", "h6", "p"}
_FORM = {"input", "option", "optgroup", "select", "button", "datalist", "textarea"}
_CLOSE_A_PARAGRAPH = ["address", "article", "aside", "blockquote", "details", "div", "dl"]
_CLOSE_A_PARAGRAPH += ["fieldset", "figcaption", "figure", "footer", "form", "header", "hr"]
_CLOSE_A_PARAGRAPH += ["main", "nav", "ol", "pre", "section", "table", "ul"]
IMPLIED_CLOSE: dict[str, set[str]] = {
    "tr": {"tr", "th", "td"},
    "th": {"th"},
    "td": {"thead", "th", "td"},
    "body": {"head", "link", "script"},
    "a": {"a"},
    "li": {"li"},
    "p": _PARAGRAPH,
    **dict.fromkeys(("h1", "h2", "h3", "h4", "h5", "h6"), _HEADINGS),
    **dict.fromkeys(("select", "input", "output", "button", "datalist", "textarea"), _FORM),
    "option": {"option"},
    "optgroup": {"optgroup", "option"},
    "dd": {"dd", "dt"},
    "dt": {"dd", "dt"},
    **dict.fromkeys(_CLOSE_A_PARAGRAPH, _PARAGRAPH),
    "rt": {"rt", "rp"},
    "rp": {"rt", "rp"},
    "tbody": {"thead", "tbody"},
    "tfoot": {"thead", "tbody"},
}
_DATA_IMAGE = re.compile(r"data:image/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/=\s]+)", re.I)
# The control bytes text has: tab, newline, form feed, carriage return, and the escape that
# starts a terminal colour code in a tool's log.
TEXT_CONTROLS = (9, 10, 12, 13, 27)
# A terminal escape sequence (a CSI one such as a colour, or a two-character one), which says
# how to show text and is not text itself.
_ANSI = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|[0-~])")
# HTML's whitespace, which a browser shows as one space wherever it runs.
_SPACE = re.compile(r"[ \t\n\r\f]+")

USE_DETAILS = "use get_dataset_details for Galaxy's summary of it"
BINARY = f"This dataset is binary, not text, a PDF or an image; {USE_DETAILS}."
NOT_UTF8 = f"This dataset is not UTF-8 text; {USE_DETAILS}."
NOT_A_PDF = f"This dataset could not be opened as a PDF; {USE_DETAILS}."
UNREADABLE_IMAGE = (
    f"Only PNG and JPEG images, and GIF or WebP images up to {IMAGE_BYTES} bytes, can be "
    f"read; {USE_DETAILS}."
)
ONLY_PDF_PAGES = "Only a PDF has pages; leave page at 1."

PDF_LAYOUT = (
    "PDF text follows the page layout only roughly; look at the page image (include_image) "
    "for tables, columns and figures."
)
PDF_NO_TEXT = "This page has no text to extract; look at its image (include_image)."
PICTURE_FITTED = (
    f"A picture over {IMAGE_EDGE} pixels a side or {IMAGE_BYTES} bytes is scaled down and "
    "compressed to fit, so its pixels may not be the original ones."
)
IMAGE_NOT_ASKED = "Pass include_image to see the picture."
TEXT_HAS_NO_IMAGE = "A text dataset has no image to return."
GZIP_CUT = f"Only the first {MAX_DATASET_BYTES} bytes of the decompressed content were read."
REPLACED = "The text is not valid UTF-8; replacement characters may hide some of it."
TEXT_CUT = (
    f"The text stops before max_chars to keep the result within {RESULT_CHARS} characters; "
    "read on from next_offset."
)
HTML_STATIC = (
    "Only the HTML's own text is read: scripts, styles, external files and SVG, canvas or "
    "interactive charts are not."
)
HTML_MERGED = "Tables with merged cells are flattened to tab-separated rows."
HTML_FIGURE_CAP = f"Only the first {MAX_FIGURES} figures are listed."
HTML_FIGURES = (
    "A figure's label is only its alt text; look at the figure (include_image with its "
    "image_index) before describing it."
)

# PDFium is not thread-safe, and the server runs tools on worker threads.
_PDFIUM = threading.Lock()


class _Preformatted(str):
    """Text inside a PREFORMATTED element, read with its whitespace as it is."""


def _fold(text: str) -> str:
    """Spaces run together, none beside a tab or a line break, and at most one blank line."""
    text = re.sub(r" {2,}", " ", text)
    text = re.sub(r" *([\t\n]) *", r"\1", text)
    return re.sub(r"\n{3,}", "\n\n", text)


@dataclass
class Picture:
    mime_type: str
    data: bytes


def check_request(page: int, offset: int, max_chars: int, image_index: int) -> None:
    """Refuse a window nobody should ask for, before anything is sent to Galaxy."""
    if page < 1:
        raise ValueError(f"page must be 1 or greater (got {page})")
    if offset < 0:
        raise ValueError(f"offset must be 0 or greater (got {offset})")
    if not 1 <= max_chars <= MAX_CHARS:
        raise ValueError(f"max_chars must be between 1 and {MAX_CHARS} (got {max_chars})")
    if image_index < 0:
        raise ValueError(f"image_index must be 0 or greater (got {image_index})")


def sniff(raw: bytes) -> str | None:
    """The picture type these bytes start like, of the four a model takes."""
    if raw.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if raw.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if raw[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "image/webp"
    return None


def readable_picture(raw: bytes) -> bool:
    """Whether picture() can send these bytes: PNG or JPEG of any size, small GIF or WebP."""
    kind = sniff(raw)
    return kind in ("image/png", "image/jpeg") or (kind is not None and len(raw) <= IMAGE_BYTES)


def picture(raw: bytes) -> Picture:
    """The picture to send for bytes readable_picture accepts.

    GIF and WebP go as they are, because nothing here decodes them; PNG and JPEG are fitted.
    """
    kind = sniff(raw)
    assert kind is not None
    if kind in ("image/gif", "image/webp"):
        return Picture(kind, raw)
    with Image.open(io.BytesIO(raw)) as source:
        return fit(source)


def fit(image: Image.Image) -> Picture:
    """At most IMAGE_EDGE pixels a side and IMAGE_BYTES encoded.

    PNG when it fits, because it keeps text and lines sharp, and in one grey channel when the
    picture has no colour, as a page of text usually has none; otherwise JPEG at falling
    quality. When neither fits, the picture is drawn smaller by what the smallest encoding
    overshot, with a little to spare, so it loses no more resolution than it has to.
    """
    if image.mode.startswith("I"):
        # 16-bit grey: Pillow would clip every level above 255 to white, so keep the high
        # byte, as the other server does.
        image = image.convert("I").point(lambda level: level * (1 / 256)).convert("L")
    source = image.convert("RGBA")
    red, green, blue, alpha = source.split()
    grey = (
        ImageChops.difference(red, green).getbbox() is None
        and ImageChops.difference(green, blue).getbbox() is None
        and alpha.getextrema() == (255, 255)
    )
    scale = min(1.0, IMAGE_EDGE / max(source.size))
    while True:
        size = (max(1, int(source.width * scale)), max(1, int(source.height * scale)))
        rgba = source if size == source.size else source.resize(size, Image.Resampling.BOX)
        encoded = io.BytesIO()
        (rgba.convert("L") if grey else rgba).save(encoded, format="PNG")
        if encoded.tell() <= IMAGE_BYTES:
            return Picture("image/png", encoded.getvalue())
        # JPEG has no transparency, so the picture is laid on white first.
        flat = Image.new("RGB", rgba.size, (255, 255, 255))
        flat.paste(rgba, mask=rgba.getchannel("A"))
        for quality in JPEG_QUALITIES:
            encoded = io.BytesIO()
            flat.save(encoded, format="JPEG", quality=quality)
            if encoded.tell() <= IMAGE_BYTES:
                return Picture("image/jpeg", encoded.getvalue())
        # The bytes go with the number of pixels, so the sides shrink by the square root.
        scale *= min(0.95, (IMAGE_BYTES / encoded.tell()) ** 0.5)


def _data_image(src: str) -> bytes | None:
    """An embedded figure's bytes, when src is a data: URI of a picture readable_picture takes."""
    match = _DATA_IMAGE.fullmatch(src)
    if match is None:
        return None
    try:
        raw = base64.b64decode(re.sub(r"\s", "", match[2]), validate=True)
    except binascii.Error:
        return None
    declared = "image/" + match[1].lower()
    return raw if sniff(raw) == declared and readable_picture(raw) else None


class _ReportHTML(HTMLParser):
    """An HTML report's visible text, with block breaks, headings and table cells kept."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        # (tag, hidden) for every open element: text inside a hidden one is not read.
        self.stack: list[tuple[str, bool]] = []
        self.parts: list[str] = []
        # Whether the last thing read was a PREFORMATTED start tag, whose line break right
        # after it HTML drops.
        self.preformatted_start = False
        self.figures: list[dict[str, Any]] = []
        self.sources: dict[int, bytes] = {}
        self.figure_count = 0
        self.merged_cells = False
        # Cells started in the current row, so each but the first is set off by a tab.
        self.cells = 0

    def in_cell(self) -> bool:
        return any(tag in ("td", "th") for tag, _ in self.stack)

    def text(self) -> str:
        """The text read, one line per block and per table row, cells split by tabs.

        Preformatted text is kept as it is; everything around it is folded.
        """
        pieces: list[str] = []
        loose: list[str] = []
        for part in self.parts:
            if isinstance(part, _Preformatted):
                pieces += [_fold("".join(loose)), part]
                loose = []
            else:
                loose.append(part)
        return ("".join(pieces) + _fold("".join(loose))).strip()

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.preformatted_start = tag in PREFORMATTED
        attributes = dict(attrs)
        # An end tag HTML lets an author leave out, closed as the other server's parser
        # closes it: without this a <body> after an unclosed <head> stayed hidden.
        while self.stack and self.stack[-1][0] in IMPLIED_CLOSE.get(tag, ()):
            self.stack.pop()
        hidden = bool(self.stack) and self.stack[-1][1] or tag in HIDDEN or "hidden" in attributes
        # A block inside a table cell is only a space, so its row stays on one line.
        within_cell = self.in_cell()
        if tag not in VOID:
            self.stack.append((tag, hidden))
        if hidden:
            return
        if tag in BLOCKS:
            self.parts.append(" " if within_cell else "\n")
        if tag == "tr":
            self.cells = 0
        if re.fullmatch(r"h[1-6]", tag):
            self.parts.append("#" * int(tag[1]) + " ")
        if tag == "li":
            self.parts.append("- ")
        if tag in ("td", "th"):
            if self.cells:
                self.parts.append("\t")
            self.cells += 1
            spans = (attributes.get(key, "1") for key in ("colspan", "rowspan"))
            self.merged_cells |= any(span != "1" for span in spans)
        if tag == "img":
            index = self.figure_count
            self.figure_count += 1
            if index >= MAX_FIGURES:
                return
            label = _SPACE.sub(" ", attributes.get("alt") or "Figure").strip()[:500]
            self.parts.append(f" [Figure {index}: {label}] ")
            source = _data_image(attributes.get("src") or "")
            if source is not None:
                self.sources[index] = source
            self.figures.append({"index": index, "label": label, "available": source is not None})

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.handle_starttag(tag, attrs)
        if tag not in VOID:
            self.handle_endtag(tag)

    def handle_endtag(self, tag: str) -> None:
        self.preformatted_start = False
        shown = not self.stack or not self.stack[-1][1]
        for index in range(len(self.stack) - 1, -1, -1):
            if self.stack[index][0] == tag:
                del self.stack[index:]
                break
        # Rows are set apart by their start tags alone, so a table has no blank lines in it.
        if shown and tag in BLOCKS and tag != "tr":
            self.parts.append(" " if self.in_cell() else "\n")

    def handle_data(self, data: str) -> None:
        start, self.preformatted_start = self.preformatted_start, False
        if self.stack and self.stack[-1][1]:
            return
        if any(tag in PREFORMATTED for tag, _ in self.stack):
            self.parts.append(_Preformatted(data[1:] if start and data[:1] == "\n" else data))
        else:
            self.parts.append(_SPACE.sub(" ", data))


def _gunzip(raw: bytes) -> tuple[bytes, bool]:
    """The decompressed bytes, at most MAX_DATASET_BYTES, and whether there were more.

    A cut that falls inside a UTF-8 character leaves that character out, so the text before
    it still decodes.
    """
    with gzip.GzipFile(fileobj=io.BytesIO(raw)) as source:
        data = source.read(MAX_DATASET_BYTES + 1)
    if len(data) <= MAX_DATASET_BYTES:
        return data, False
    return _whole_characters(data[:MAX_DATASET_BYTES]), True


def _whole_characters(data: bytes) -> bytes:
    """data without a UTF-8 character its end cuts short."""
    start = len(data)
    # A character is at most four bytes: a lead byte and up to three continuation bytes.
    while start > 0 and len(data) - start < 4 and data[start - 1] & 0xC0 == 0x80:
        start -= 1
    if start == 0:
        return data
    lead = data[start - 1]
    needs = (
        2 if lead >> 5 == 0b110 else 3 if lead >> 4 == 0b1110 else 4 if lead >> 3 == 0b11110 else 1
    )
    return data[: start - 1] if len(data) - (start - 1) < needs else data


def _pdf(raw: bytes, page: int, include_image: bool) -> tuple[str, int, Picture | None]:
    """One page's text, the page count, and the page drawn when asked for."""
    with _PDFIUM:
        try:
            document = pdfium.PdfDocument(raw)
        except pdfium.PdfiumError:
            raise ValueError(NOT_A_PDF) from None
        try:
            page_count = len(document)
            if page > page_count:
                raise ValueError(f"page {page} is past the end: this PDF has {page_count} pages.")
            sheet = document[page - 1]
            text = sheet.get_textpage().get_text_range()
            shown = None
            if include_image:
                width, height = sheet.get_size()
                drawn = sheet.render(scale=IMAGE_EDGE / max(int(width), int(height)))
                shown = fit(drawn.to_pil())
        finally:
            document.close()
    return text.replace("\r\n", "\n").strip(), page_count, shown


def read_report(
    raw: bytes,
    extension: str,
    *,
    page: int,
    offset: int,
    include_image: bool,
    image_index: int,
    is_html: Callable[[], bool],
) -> tuple[dict[str, Any], Picture | None]:
    """What these bytes read as, the whole text with it, and the picture to send, if any.

    ``window`` then takes the part of the text one result carries.

    ``extension`` is Galaxy's. ``is_html`` says whether that datatype is HTML; it is asked
    only of text, since it may cost a request. Raises ValueError with the whole sentence when
    the bytes cannot be read or the window asked for is not there.
    """
    limitations: list[str] = []
    figures: list[dict[str, Any]] = []
    shown: Picture | None = None
    page_count = 1
    if extension == "pdf" or raw.startswith(b"%PDF-"):
        kind = "pdf"
        text, page_count, shown = _pdf(raw, page, include_image)
        limitations.append(PDF_LAYOUT)
        if not text:
            limitations.append(PDF_NO_TEXT)
    elif page != 1:
        raise ValueError(ONLY_PDF_PAGES)
    elif extension in IMAGE_FORMATS or sniff(raw) is not None:
        if not readable_picture(raw):
            raise ValueError(UNREADABLE_IMAGE)
        kind, text = "image", ""
        if include_image:
            shown = picture(raw)
            limitations.append(PICTURE_FITTED)
        else:
            limitations.append(IMAGE_NOT_ASKED)
    else:
        if raw.startswith(b"\x1f\x8b"):
            raw, cut = _gunzip(raw)
            if cut:
                limitations.append(GZIP_CUT)
        if any(byte < 32 and byte not in TEXT_CONTROLS for byte in raw[:65536]):
            raise ValueError(BINARY)
        try:
            text = raw.decode("utf-8-sig")
        except UnicodeDecodeError:
            if extension not in LENIENT_TEXT:
                raise ValueError(NOT_UTF8) from None
            text = raw.decode("utf-8-sig", errors="replace")
            limitations.append(REPLACED)
        text = _ANSI.sub("", text)
        if is_html():
            kind = "html"
            parser = _ReportHTML()
            parser.feed(text)
            parser.close()
            text = parser.text()
            figures = parser.figures
            limitations.append(HTML_STATIC)
            if parser.merged_cells:
                limitations.append(HTML_MERGED)
            if parser.figure_count > MAX_FIGURES:
                limitations.append(HTML_FIGURE_CAP)
            if figures:
                limitations.append(HTML_FIGURES)
            if include_image:
                source = parser.sources.get(image_index)
                if source is None:
                    limitations.append(
                        f"Figure {image_index} cannot be returned: only a figure listed as "
                        "available can."
                    )
                else:
                    shown = picture(source)
                    limitations.append(PICTURE_FITTED)
        else:
            kind = "text"
            if include_image:
                limitations.append(TEXT_HAS_NO_IMAGE)

    if offset > len(text):
        raise ValueError(
            f"offset {offset} is past the end of the text, which has {len(text)} characters."
        )
    return {
        "kind": kind,
        "text": text,
        "page": page,
        "page_count": page_count,
        "next_page": page + 1 if page < page_count else None,
        "figures": figures,
        "image_returned": shown is not None,
        "limitations": limitations,
    }, shown


def wire_length(sent: str) -> int:
    """How many characters a client counts in a result sent as this JSON.

    UTF-16 code units, as a client written in JavaScript counts a string: a character outside
    the Basic Multilingual Plane, an emoji say, counts two.
    """
    return len(sent.encode("utf-16-le")) // 2


def window(
    report: dict[str, Any], offset: int, max_chars: int, size: Callable[[dict[str, Any]], int]
) -> dict[str, Any]:
    """The data to send: report's text from offset, as much of max_chars as fits.

    ``size`` measures the whole result carrying the data, and the text is the longest that
    keeps it within RESULT_BUDGET, found by halving, since what a character costs depends on
    the character. At least one character comes back while any is left, so next_offset always
    moves on; figures are dropped from the end of the list only when even that one would not
    fit.
    """
    text = report["text"]
    total = len(text)
    figures = report["figures"]

    def data(count: int, listed: int) -> dict[str, Any]:
        excerpt = text[offset : offset + count]
        end = offset + len(excerpt)
        limitations = list(report["limitations"])
        if end < total and count < max_chars:
            limitations.append(TEXT_CUT)
        if listed < len(figures):
            limitations.append(
                f"Only the first {listed} figures are listed, to keep the result within its "
                "size limit."
            )
        return {
            "kind": report["kind"],
            "text": excerpt,
            "offset": offset,
            "characters_returned": len(excerpt),
            "total_characters": total,
            "next_offset": end if end < total else None,
            "page": report["page"],
            "page_count": report["page_count"],
            "next_page": report["next_page"],
            "figures": figures[:listed],
            "image_returned": report["image_returned"],
            "limitations": limitations,
        }

    def fits(count: int, listed: int) -> bool:
        return size(data(count, listed)) <= RESULT_BUDGET

    least = min(1, total - offset)
    listed = len(figures)
    while listed > 0 and not fits(least, listed):
        listed -= 1
    if fits(max_chars, listed):
        return data(max_chars, listed)
    # least fits, or nothing does; max_chars does not.
    low, high = least, max_chars
    while high - low > 1:
        middle = (low + high) // 2
        if fits(middle, listed):
            low = middle
        else:
            high = middle
    return data(low, listed)
