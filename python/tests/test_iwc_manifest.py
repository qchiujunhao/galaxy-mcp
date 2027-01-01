"""The IWC manifest is kept for an hour."""

from unittest.mock import Mock, patch

import pytest
import requests

from galaxy_mcp import server


def _reply(*names):
    return Mock(json=lambda: [{"workflows": [{"trsID": name} for name in names]}])


def _down():
    return Mock(raise_for_status=Mock(side_effect=requests.HTTPError("503")))


def _ids():
    return [workflow["trsID"] for workflow in server._fetch_iwc_workflows().data]


def test_manifest_is_fetched_again_after_an_hour():
    with (
        patch.object(server.requests, "get", side_effect=[_reply("a"), _reply("a", "b")]) as get,
        patch.object(server.time, "monotonic") as now,
    ):
        now.return_value = 0
        assert _ids() == ["a"]
        now.return_value = 3599
        assert _ids() == ["a"]
        assert get.call_count == 1
        now.return_value = 3600
        assert _ids() == ["a", "b"]
        # Without a limit, a stalled IWC would block the tools instead of leaving the last manifest.
        assert get.call_args.kwargs["timeout"] == 30


def test_last_manifest_serves_while_iwc_is_down():
    with (
        patch.object(server.requests, "get", side_effect=[_down(), _reply("a"), _down()]) as get,
        patch.object(server.time, "monotonic") as now,
    ):
        now.return_value = 0
        with pytest.raises(requests.HTTPError):
            _ids()
        assert _ids() == ["a"]
        now.return_value = 3600
        assert _ids() == ["a"]
        assert _ids() == ["a"]
        assert get.call_count == 3
