"""Small datasets for read_dataset_report, built in code so no binary file is checked in."""

from __future__ import annotations

import base64
import io
from typing import Any

from PIL import Image


def paper_pdf() -> bytes:
    """One page of 7-point type in two columns, as dense as a journal article."""
    words = ["reads", "were", "aligned", "to", "the", "reference", "and", "counted", "per"]
    words += ["gene", "before", "testing"]
    lines = []
    for row in range(95):
        line = " ".join(words[(row + i) % len(words)] for i in range(13))
        for left in (30, 310):
            lines.append(f"BT /F1 7 Tf {left} {770 - 8.5 * row:.1f} Td ({line}) Tj ET")
    return pdf([""], stream=" ".join(lines).encode())


def pdf(pages: list[str], *, stream: bytes | None = None) -> bytes:
    """A PDF with one line of text per page and a vector figure (a line and a box) under it.

    ``stream`` replaces every page's content, for a page drawn some other way.
    """
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids ["
        + b" ".join(b"%d 0 R" % (4 + 2 * i) for i in range(len(pages)))
        + b"] /Count %d >>" % len(pages),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    for i, line in enumerate(pages):
        content = stream or (
            b"BT /F1 18 Tf 72 720 Td (" + line.encode("latin-1") + b") Tj ET "
            b"0 0 1 RG 4 w 72 500 m 300 650 l S 0.8 0.2 0.2 rg 100 400 150 80 re f"
        )
        objects.append(
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
            b"/Resources << /Font << /F1 3 0 R >> >> /Contents %d 0 R >>" % (5 + 2 * i)
        )
        objects.append(b"<< /Length %d >>\nstream\n" % len(content) + content + b"\nendstream")
    out = io.BytesIO()
    out.write(b"%PDF-1.4\n")
    offsets = []
    for number, body in enumerate(objects, start=1):
        offsets.append(out.tell())
        out.write(b"%d 0 obj\n" % number + body + b"\nendobj\n")
    xref = out.tell()
    out.write(b"xref\n0 %d\n0000000000 65535 f \n" % (len(objects) + 1))
    for offset in offsets:
        out.write(b"%010d 00000 n \n" % offset)
    out.write(
        b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objects) + 1, xref)
    )
    return out.getvalue()


def png(width: int, height: int, *, noisy: bool = False) -> bytes:
    """A PNG: flat colour bands, or with noisy=True a gradient no PNG compresses well."""
    image = Image.new("RGB", (width, height), (255, 255, 255))
    if noisy:
        image = Image.radial_gradient("L").resize((width, height)).convert("RGB")
        image = Image.blend(image, Image.effect_noise((width, height), 80).convert("RGB"), 0.5)
    else:
        for x in range(0, width, max(1, width // 4)):
            image.paste((40 * x % 256, 120, 200), (x, 0, x + max(1, width // 8), height))
    encoded = io.BytesIO()
    image.save(encoded, format="PNG")
    return encoded.getvalue()


def fastqc_html(figure: bytes) -> str:
    """A FastQC-like report: a summary list, a table, one embedded figure and one linked."""
    encoded = base64.b64encode(figure).decode()
    return (
        "<!DOCTYPE html><html><head><title>FastQC Report</title>"
        "<style>body { color: red }</style><script>var hidden = 1;</script></head><body>"
        "<h1>FastQC Report</h1><p>reads_1.fastq</p>"
        "<h2>Summary</h2><ul><li>[PASS] Basic Statistics</li>"
        "<li>[WARN] Per base sequence content</li></ul>"
        "<table><tr><th>Measure</th><th>Value</th></tr>"
        "<tr><td>Total Sequences</td><td>1000</td></tr>"
        "<tr><td>%GC</td><td>48</td></tr></table>"
        f'<h2>Per base sequence quality</h2><img alt="Per base quality graph" '
        f'src="data:image/png;base64,{encoded}">'
        '<img alt="Logo" src="logo.png"><div hidden>not shown</div>'
        "<p>Fish &amp; chips</p></body></html>"
    )


def big_table_html(figure: bytes, rows: int) -> bytes:
    """A report with one embedded figure over a table that JSON has to escape a good deal of."""
    encoded = base64.b64encode(figure).decode()
    body = "".join(
        f'<tr><td>sample_{i}</td><td>"{i * 37 % 1000}" \\ {i / 7:.3f}</td><td>PASS</td></tr>'
        for i in range(rows)
    )
    return (
        f'<html><body><h1>Report</h1><img alt="Coverage" src="data:image/png;base64,{encoded}">'
        f"<table>{body}</table></body></html>"
    ).encode()


def _classes(*names: str) -> dict[str, bool]:
    return {f"galaxy.datatypes.{name}": True for name in names}


# An excerpt of Galaxy's /api/datatypes/types_and_mapping, as usegalaxy.org answers it: classes
# by their full path, and a datatype added in the registry's configuration under a class of
# its own (galaxy.datatypes.registry.Html for ludwig_report.html) that subclasses the one
# html names. hocr and immuneml_receptors.html are built on Html too.
DATATYPES_MAPPING: dict[str, Any] = {
    "ext_to_class_name": {
        "html": "galaxy.datatypes.text.Html",
        "ludwig_report.html": "galaxy.datatypes.registry.Html",
        "immuneml_receptors.html": "galaxy.datatypes.registry.Html",
        "hocr": "galaxy.datatypes.text.Hocr",
        "tabular": "galaxy.datatypes.tabular.Tabular",
        "txt": "galaxy.datatypes.data.Text",
        "fastqsanger.gz": "galaxy.datatypes.registry.FastqSangerGz",
    },
    "class_to_classes": {
        "galaxy.datatypes.text.Html": _classes("data.Data", "data.Text", "text.Html"),
        "galaxy.datatypes.registry.Html": _classes(
            "data.Data", "data.Text", "registry.Html", "text.Html"
        ),
        "galaxy.datatypes.text.Hocr": _classes("data.Data", "data.Text", "text.Hocr", "text.Html"),
        "galaxy.datatypes.tabular.Tabular": _classes(
            "data.Data", "data.Text", "tabular.Tabular", "tabular.TabularData"
        ),
        "galaxy.datatypes.data.Text": _classes("data.Data", "data.Text"),
        "galaxy.datatypes.registry.FastqSangerGz": _classes(
            "binary.Binary",
            "binary.CompressedArchive",
            "binary.DynamicCompressedArchive",
            "binary.GzDynamicCompressedArchive",
            "data.Data",
            "data.Text",
            "registry.FastqSangerGz",
            "sequence.BaseFastq",
            "sequence.Fastq",
            "sequence.FastqSanger",
            "sequence.Sequence",
        ),
    },
}
