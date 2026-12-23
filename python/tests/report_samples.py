"""Small datasets for read_dataset_report, built in code so no binary file is checked in."""

from __future__ import annotations

import base64
from typing import Any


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
