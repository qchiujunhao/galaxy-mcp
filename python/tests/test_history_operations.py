"""
Test history-related operations
"""

import asyncio
import contextlib
import json
from unittest.mock import Mock, patch

import bioblend
import pytest
import responses
from bioblend.galaxy import GalaxyInstance

from .test_helpers import (
    galaxy_state,
    get_histories_fn,
    get_history_contents_fn,
    get_history_details_fn,
    list_history_ids_fn,
    update_history_fn,
)


@contextlib.contextmanager
def galaxy_contents(rows):
    """Galaxy's contents index as the stats media type answers it.

    Filtered by the q/qv pairs, sorted by ``order``, windowed by limit and offset, and
    counted, from the query the tool sent. Yields the requests made, so a test can read
    what was asked for.
    """
    asked = []

    def get(url, params=None, headers=None, **_kwargs):
        asked.append({"url": url, "params": params, "headers": headers})
        where = dict(zip(params.get("q", []), params.get("qv", []), strict=True))
        matching = [
            row
            for row in rows
            if not (where.get("deleted") == "False" and row.get("deleted", False))
            and not (where.get("visible") == "True" and not row.get("visible", True))
        ]
        # Galaxy's build_order_by: one sort per comma-separated key, in that order.
        for key in reversed(params.get("order", "hid-asc").split(",")):
            field, _, direction = key.partition("-")
            matching = sorted(matching, key=lambda row: row[field], reverse=direction == "dsc")
        offset, limit = params.get("offset", 0), params["limit"]
        response = Mock()
        response.status_code = 200
        response.raise_for_status.return_value = None
        response.json.return_value = {
            "contents": matching[offset : offset + limit],
            "stats": {"total_matches": len(matching)},
        }
        return response

    with patch("galaxy_mcp.server.requests.get", side_effect=get):
        yield asked


@contextlib.contextmanager
def galaxy_histories(rows):
    """A connected Galaxy whose user has these histories, most recently created first.

    The index filters by the q/qv pair before it cuts the window, returns only ``keys`` when
    asked to, and sends no total; the count takes no filter. Yields the requests made.
    """
    asked = []

    def index(request):
        params = request.params
        asked.append(("/api/histories", dict(params)))
        matching = [row for row in rows if "q" not in params or row[params["q"]] == params["qv"]]
        offset = int(params.get("offset", 0))
        page = matching[offset:][: int(params["limit"]) if "limit" in params else None]
        if "keys" in params:
            page = [{key: row[key] for key in params["keys"].split(",")} for row in page]
        return 200, {}, json.dumps(page)

    def count(request):
        asked.append(("/api/histories/count", dict(request.params)))
        return 200, {}, json.dumps(len(rows))

    gi = GalaxyInstance("https://galaxy.example", "test_key")
    with (
        responses.RequestsMock(assert_all_requests_are_fired=False) as galaxy,
        patch.dict(galaxy_state, {"connected": True, "gi": gi}),
    ):
        galaxy.add_callback("GET", "https://galaxy.example/api/histories", index)
        galaxy.add_callback("GET", "https://galaxy.example/api/histories/count", count)
        yield asked


def _histories(count):
    return [{"id": f"h{i}", "name": f"History {i}"} for i in range(count)]


class TestHistoryOperations:
    """Test history operations"""

    def test_get_histories_fn(self):
        """With no limit the newest 100 are fetched, and Galaxy counts the rest."""
        rows = _histories(250)
        with galaxy_histories(rows) as asked:
            result = get_histories_fn()

        assert result.success is True
        assert result.data == rows[:100]
        assert result.count == 100
        assert result.message == "Retrieved 100 of 250 histories"
        assert result.pagination.total_items == 250
        assert result.pagination.next_offset == 100
        assert asked == [
            ("/api/histories", {"limit": "100", "offset": "0"}),
            ("/api/histories/count", {}),
        ]

    def test_get_histories_empty(self):
        """Test get_histories with no histories"""
        with galaxy_histories([]) as asked:
            result = get_histories_fn()

        assert result.success is True
        assert result.data == []
        assert result.count == 0
        assert result.pagination.total_items == 0
        assert len(asked) == 1

    def test_list_history_ids_fn(self, mock_galaxy_instance):
        """Test list_history_ids returns simplified list"""
        with patch.dict(galaxy_state, {"connected": True, "gi": mock_galaxy_instance}):
            result = list_history_ids_fn()

            assert result.success is True
            assert result.count == 2
            assert len(result.data) == 2
            assert result.data[0] == {"id": "test_history_1", "name": "Test History 1"}
            assert result.data[1] == {"id": "test_history_2", "name": "Test History 2"}

    def test_get_history_details_fn(self, mock_galaxy_instance):
        """Test get_history_details with valid ID"""
        rows = [
            {"id": "dataset1", "hid": 1, "visible": True, "deleted": False},
            {"id": "dataset2", "hid": 2, "visible": True, "deleted": True},
            {"id": "dataset3", "hid": 3, "visible": False, "deleted": False},
        ]

        with (
            patch.dict(galaxy_state, {"connected": True, "gi": mock_galaxy_instance}),
            galaxy_contents(rows) as asked,
        ):
            result = get_history_details_fn("test_history_1")

            assert result.success is True
            assert "history" in result.data
            assert "contents_summary" in result.data
            assert result.data["history"]["id"] == "test_history_1"
            # Deleted and hidden items count, and one item is all that is fetched to count them.
            assert result.data["contents_summary"]["total_items"] == 3
            assert result.count == 3
            assert [request["params"] for request in asked] == [{"v": "dev", "limit": 1}]
            assert asked[0]["headers"]["Accept"] == (
                "application/vnd.galaxy.history.contents.stats+json"
            )
            mock_galaxy_instance.histories.show_history.assert_called_once_with(
                "test_history_1", contents=False
            )
            assert "get_history_contents(" in result.data["contents_summary"]["note"]
            assert "create_time-dsc" in result.data["contents_summary"]["note"]

    def test_get_history_details_with_dict_string(self, mock_galaxy_instance):
        """Test get_history_details treats dict string as regular ID (should fail)"""
        # What Galaxy really raises for an id it does not have: bioblend's ConnectionError
        # with the status on it. It used to be a bare Exception whose text said "404", which
        # the tool read as a missing history -- and would have read the same way for a
        # connection failure quoting a URL. The status is what says it now.
        mock_galaxy_instance.histories.show_history.side_effect = bioblend.ConnectionError(
            "GET: error 404: No route for /api/histories/x", status_code=404
        )

        with patch.dict(galaxy_state, {"connected": True, "gi": mock_galaxy_instance}):
            # User passes string representation of dict - should be treated as invalid ID
            dict_string = "{'id': 'test_history_1', 'name': 'Test History 1'}"

            with pytest.raises(ValueError, match="History ID .* not found"):
                get_history_details_fn(dict_string)

    def test_get_history_details_invalid_id(self, mock_galaxy_instance):
        """Test get_history_details with invalid ID"""
        mock_galaxy_instance.histories.show_history.side_effect = Exception("Invalid history ID")

        with patch.dict(galaxy_state, {"connected": True, "gi": mock_galaxy_instance}):
            # Check for the exact validation error or API error
            with pytest.raises(ValueError) as exc_info:
                get_history_details_fn("invalid_id")

            # Either validation error or API error is acceptable. The API one now goes
            # through format_error like the rest of the server, so it reads "Get history
            # details failed: ..." and carries the context.
            assert "Get history details failed" in str(exc_info.value)
            assert "history_id=invalid_id" in str(exc_info.value)

    def test_not_connected_errors(self):
        """Test operations fail when not connected"""
        with patch.dict(galaxy_state, {"connected": False}):
            with pytest.raises(Exception):
                get_histories_fn()

            with pytest.raises(Exception):
                list_history_ids_fn()

            with pytest.raises(Exception):
                get_history_details_fn("any_id")

    def test_get_history_contents_paginated(self, mock_galaxy_instance):
        """Test get_history_contents with pagination"""
        # Mock show_history to return all contents
        rows = [
            {"id": "dataset1", "hid": 1, "visible": True, "deleted": False},
            {"id": "dataset2", "hid": 2, "visible": True, "deleted": False},
            {"id": "dataset3", "hid": 3, "visible": True, "deleted": False},
            {"id": "dataset4", "hid": 4, "visible": True, "deleted": False},
            {"id": "dataset5", "hid": 5, "visible": True, "deleted": False},
        ]

        with (
            patch.dict(galaxy_state, {"connected": True, "gi": mock_galaxy_instance}),
            galaxy_contents(rows),
        ):
            from tests.test_helpers import get_history_contents_fn

            result = get_history_contents_fn("test_history_1", limit=2, offset=0)

            assert result.success is True
            assert "contents" in result.data
            assert result.data["history_id"] == "test_history_1"
            assert len(result.data["contents"]) == 2
            assert result.pagination is not None
            assert result.pagination.total_items == 5
            assert result.pagination.has_next is True
            assert result.pagination.has_previous is False
            assert result.pagination.next_offset == 2

    def test_get_history_contents_no_pagination(self, mock_galaxy_instance):
        """Test get_history_contents without pagination (default)"""
        rows = [
            {"id": "dataset1", "hid": 1, "visible": True, "deleted": False},
            {"id": "dataset2", "hid": 2, "visible": True, "deleted": False},
            {"id": "dataset3", "hid": 3, "visible": True, "deleted": False},
        ]

        with (
            patch.dict(galaxy_state, {"connected": True, "gi": mock_galaxy_instance}),
            galaxy_contents(rows),
        ):
            from tests.test_helpers import get_history_contents_fn

            result = get_history_contents_fn("test_history_1")

            assert result.success is True
            assert len(result.data["contents"]) == 3
            assert result.pagination is not None
            assert result.pagination.total_items == 3
            assert result.pagination.has_next is False
            assert result.pagination.has_previous is False

    def test_get_history_contents_most_recent_first(self, mock_galaxy_instance):
        """Test get_history_contents with ordering for most recent datasets"""
        rows = [
            {
                "id": "dataset3",
                "hid": 3,
                "create_time": "2023-11-29T08:00:00",
                "visible": True,
                "deleted": False,
            },
            {
                "id": "dataset4",
                "hid": 4,
                "create_time": "2023-11-30T09:00:00",
                "visible": True,
                "deleted": False,
            },
            {
                "id": "dataset5",
                "hid": 5,
                "create_time": "2023-12-01T10:00:00",
                "visible": True,
                "deleted": False,
            },
        ]

        with (
            patch.dict(galaxy_state, {"connected": True, "gi": mock_galaxy_instance}),
            galaxy_contents(rows) as asked,
        ):
            from tests.test_helpers import get_history_contents_fn

            result = get_history_contents_fn("test_history_1", limit=2, order="create_time-dsc")

            assert result.success is True
            assert len(result.data["contents"]) == 2
            assert result.data["contents"][0]["id"] == "dataset5"  # Most recent first
            assert result.data["contents"][1]["id"] == "dataset4"
            assert result.pagination.total_items == 3

            # Galaxy sorted and cut the page, from one request.
            assert len(asked) == 1
            assert asked[0]["params"]["order"] == "create_time-dsc,hid-asc"
            assert asked[0]["params"]["limit"] == 2

    def test_update_history_name(self, mock_galaxy_instance):
        """Test update_history updates the history name"""
        mock_galaxy_instance.histories.update_history.return_value = {
            "id": "test_history_1",
            "name": "Renamed History",
            "state": "ok",
        }

        with patch.dict(galaxy_state, {"connected": True, "gi": mock_galaxy_instance}):
            result = update_history_fn("test_history_1", name="Renamed History")

            assert result.success is True
            assert result.data["id"] == "test_history_1"
            assert result.data["name"] == "Renamed History"
            assert "name" in result.message
            mock_galaxy_instance.histories.update_history.assert_called_once_with(
                "test_history_1", name="Renamed History"
            )

    def test_update_history_multiple_fields(self, mock_galaxy_instance):
        """Test update_history can update several fields in a single call"""
        mock_galaxy_instance.histories.update_history.return_value = {
            "id": "test_history_1",
            "name": "New Name",
            "annotation": "QC'd",
            "tags": ["rnaseq", "final"],
        }

        with patch.dict(galaxy_state, {"connected": True, "gi": mock_galaxy_instance}):
            result = update_history_fn(
                "test_history_1",
                name="New Name",
                annotation="QC'd",
                tags=["rnaseq", "final"],
            )

            assert result.success is True
            mock_galaxy_instance.histories.update_history.assert_called_once_with(
                "test_history_1",
                name="New Name",
                annotation="QC'd",
                tags=["rnaseq", "final"],
            )

    def test_update_history_omits_none_fields(self, mock_galaxy_instance):
        """Test that None fields are not forwarded to bioblend"""
        mock_galaxy_instance.histories.update_history.return_value = {
            "id": "test_history_1",
            "deleted": True,
        }

        with patch.dict(galaxy_state, {"connected": True, "gi": mock_galaxy_instance}):
            update_history_fn("test_history_1", deleted=True)

            mock_galaxy_instance.histories.update_history.assert_called_once_with(
                "test_history_1", deleted=True
            )

    def test_update_history_no_fields_raises(self, mock_galaxy_instance):
        """Test update_history raises when no fields are provided"""
        with patch.dict(galaxy_state, {"connected": True, "gi": mock_galaxy_instance}):
            with pytest.raises(ValueError, match="No fields provided"):
                update_history_fn("test_history_1")

    def test_update_history_invalid_id(self, mock_galaxy_instance):
        """Test update_history raises ValueError for an invalid history ID"""
        mock_galaxy_instance.histories.update_history.side_effect = Exception("404 Not Found")

        with patch.dict(galaxy_state, {"connected": True, "gi": mock_galaxy_instance}):
            with pytest.raises(ValueError, match="Update history"):
                update_history_fn("nonexistent_id", name="New Name")

    def test_update_history_not_connected(self):
        """Test update_history raises when not connected"""
        with patch.dict(galaxy_state, {"connected": False, "gi": None}):
            with pytest.raises(Exception):
                update_history_fn("test_history_1", name="New Name")

    def test_get_history_contents_with_collections(self, mock_galaxy_instance):
        """Test get_history_contents returns both datasets and collections with proper type flags"""
        # Mock show_history to return both datasets and collections
        rows = [
            {
                "id": "dataset1",
                "name": "My Dataset",
                "hid": 1,
                "visible": True,
                "deleted": False,
                "state": "ok",
            },
            {
                "id": "collection1",
                "name": "My Collection",
                "hid": 2,
                "collection_type": "list",
                "visible": True,
                "deleted": False,
                "state": "ok",
            },
            {
                "id": "dataset2",
                "name": "Another Dataset",
                "hid": 3,
                "visible": True,
                "deleted": False,
                "state": "ok",
            },
        ]

        with (
            patch.dict(galaxy_state, {"connected": True, "gi": mock_galaxy_instance}),
            galaxy_contents(rows) as asked,
        ):
            from tests.test_helpers import get_history_contents_fn

            result = get_history_contents_fn("test_history_1")

            assert result.success is True
            assert len(result.data["contents"]) == 3
            assert result.pagination.total_items == 3

            # Check that datasets are marked correctly
            assert result.data["contents"][0]["history_content_type"] == "dataset"
            assert result.data["contents"][0]["id"] == "dataset1"

            # Check that collections are marked correctly
            assert result.data["contents"][1]["history_content_type"] == "dataset_collection"
            assert result.data["contents"][1]["id"] == "collection1"
            assert result.data["contents"][1]["collection_type"] == "list"

            # Check third item is also a dataset
            assert result.data["contents"][2]["history_content_type"] == "dataset"
            assert result.data["contents"][2]["id"] == "dataset2"

            assert asked[0]["url"] == "http://localhost:8080/api/histories/test_history_1/contents"
            assert asked[0]["headers"]["Accept"] == (
                "application/vnd.galaxy.history.contents.stats+json"
            )


class TestSharedPaginationWording:
    """Both history listings describe a page the way every other listing does.

    These two used to hand-write "Page N of M." and "Showing page N of M." with
    navigation arithmetic of their own, so an agent reading one listing learned a
    sentence the next listing did not use. The helper is the wording now, and these
    pin it: the same noun-and-offset sentence, the same last-page and past-the-end
    branches, and next_offset that follows what was actually returned.
    """

    def _contents(self, count):
        return [{"id": f"d{i}", "hid": i, "visible": True, "deleted": False} for i in range(count)]

    def test_get_histories_page_reads_like_the_others(self):
        with galaxy_histories(_histories(25)):
            result = get_histories_fn(limit=10, offset=10)

        assert result.pagination.helper_text == (
            "Showing 10 of 25 histories (offset 10). Use offset=20 for the next page."
        )
        assert result.pagination.next_offset == 20
        assert result.pagination.previous_offset == 0

    def test_get_histories_last_page(self):
        with galaxy_histories(_histories(25)) as asked:
            result = get_histories_fn(limit=10, offset=20)

        assert result.pagination.helper_text == (
            "Showing 5 of 25 histories (offset 20). This is the last page."
        )
        assert result.pagination.has_next is False
        assert result.pagination.next_offset is None
        # A short page is the end of the list, so nothing is asked to count it.
        assert asked == [("/api/histories", {"limit": "10", "offset": "20"})]

    def test_get_histories_past_the_end(self):
        with galaxy_histories(_histories(5)):
            result = get_histories_fn(limit=10, offset=50)

        assert result.pagination.helper_text == (
            "offset 50 is past the end of 5 histories; use a smaller offset"
        )

    def test_get_history_contents_page_reads_like_the_others(self, mock_galaxy_instance):
        rows = self._contents(25)

        with (
            patch.dict(galaxy_state, {"connected": True, "gi": mock_galaxy_instance}),
            galaxy_contents(rows),
        ):
            from tests.test_helpers import get_history_contents_fn

            result = get_history_contents_fn("test_history_1", limit=10, offset=10)

        assert result.pagination.helper_text == (
            "Showing 10 of 25 items (offset 10). Use offset=20 for the next page."
        )
        assert result.pagination.previous_offset == 0

    def test_get_history_contents_last_page(self, mock_galaxy_instance):
        rows = self._contents(25)

        with (
            patch.dict(galaxy_state, {"connected": True, "gi": mock_galaxy_instance}),
            galaxy_contents(rows),
        ):
            from tests.test_helpers import get_history_contents_fn

            result = get_history_contents_fn("test_history_1", limit=10, offset=20)

        assert result.pagination.helper_text == (
            "Showing 5 of 25 items (offset 20). This is the last page."
        )
        assert result.pagination.next_offset is None

    def test_get_history_contents_past_the_end(self, mock_galaxy_instance):
        rows = self._contents(5)

        with (
            patch.dict(galaxy_state, {"connected": True, "gi": mock_galaxy_instance}),
            galaxy_contents(rows),
        ):
            from tests.test_helpers import get_history_contents_fn

            result = get_history_contents_fn("test_history_1", limit=10, offset=50)

        assert result.pagination.helper_text == (
            "offset 50 is past the end of 5 items; use a smaller offset"
        )


class TestNameFilterPagesTheMatches:
    """A name filter has to run before the window, or the window cannot page it.

    bioblend filters the page Galaxy already cut, so asking for one name and one
    page at a time used to answer from the wrong set: page one of ``name="B"``
    over ``[A, B]`` came back empty and claimed there was more, and page two
    reported a total of two matches when only one history matched. Galaxy filters
    before it cuts, so count, total and the navigation all describe the same set.
    """

    AB = [{"id": "hA", "name": "A"}, {"id": "hB", "name": "B"}]

    def test_first_page_of_a_name_filter_holds_the_match(self):
        with galaxy_histories(self.AB) as asked:
            result = get_histories_fn(limit=1, offset=0, name="B")

        assert result.count == 1
        assert [h["id"] for h in result.data] == ["hB"]
        assert result.pagination.total_items == 1
        assert result.pagination.has_next is False
        assert result.pagination.next_offset is None
        # Galaxy's own count takes no filter, so the matches are counted by their ids.
        assert asked == [
            ("/api/histories", {"q": "name", "qv": "B", "limit": "1", "offset": "0"}),
            ("/api/histories", {"q": "name", "qv": "B", "keys": "id"}),
        ]

    def test_second_page_of_a_name_filter_counts_only_the_matches(self):
        with galaxy_histories(self.AB):
            result = get_histories_fn(limit=1, offset=1, name="B")

        # One history matches, so the total is one however far past the end the
        # caller asked.
        assert result.pagination.total_items == 1
        assert result.pagination.has_next is False
        assert result.pagination.previous_offset == 0
        assert result.data == []

    def test_an_empty_name_is_still_a_filter(self):
        with galaxy_histories(self.AB) as asked:
            result = get_histories_fn(name="")

        assert result.data == []
        assert asked[0][1]["qv"] == ""


class TestGetHistoriesWindow:
    def test_an_offset_without_a_limit_skips_the_histories_before_it(self):
        with galaxy_histories(_histories(2)):
            result = get_histories_fn(offset=1)

        assert [h["id"] for h in result.data] == ["h1"]
        assert result.message == "Retrieved 1 of 2 histories"

    def test_a_page_over_the_output_budget_is_cut_and_the_walk_misses_nothing(self):
        rows = [{"id": f"h{i}", "name": "n" * 1000} for i in range(130)]
        with galaxy_histories(rows):
            first = get_histories_fn()
            seen = [h["id"] for h in first.data]
            page = first
            while page.pagination.has_next:
                page = get_histories_fn(offset=page.pagination.next_offset)
                seen += [h["id"] for h in page.data]

        assert first.count < 100
        assert "cut short to fit the output budget" in first.pagination.helper_text
        assert first.pagination.total_items == 130
        assert seen == [h["id"] for h in rows]

    @pytest.mark.parametrize(
        ("window", "sentence"),
        [
            ({"limit": 0}, "limit must be at least 1 (got 0)"),
            ({"offset": -1}, "offset must be 0 or greater (got -1)"),
        ],
    )
    def test_a_window_that_is_not_one_is_refused_before_any_request(self, window, sentence):
        with galaxy_histories(_histories(2)) as asked:
            with pytest.raises(ValueError) as caught:
                get_histories_fn(**window)

        assert str(caught.value) == sentence
        assert asked == []

    @pytest.mark.parametrize(
        ("replies", "name", "reason"),
        [
            ([{}], None, "the history index did not return a list"),
            ([[{"id": "h0"}], {}], None, "the history count is not a number"),
            ([[{"id": "h0"}], {}], "A", "the history index did not return a list"),
        ],
    )
    def test_a_reply_of_another_shape_is_refused(self, replies, name, reason):
        with galaxy_histories([]):
            with (
                patch.object(galaxy_state["gi"].histories, "_get", side_effect=replies),
                pytest.raises(ValueError, match=f"^Failed to get histories: {reason}"),
            ):
                get_histories_fn(limit=1, name=name)


class TestGetHistoryContentsRefusesAWindowThatIsNotOne:
    """A page of nothing, or one starting before the beginning, is not a page.

    This was the last listing here that validated nothing. ``limit=0`` returned an
    empty page that reported more to come and a next offset equal to the one asked
    for, so a walk sat on the same offset for ever; ``offset=-1`` sliced from the
    end of the list and then described itself with arithmetic that only holds from
    zero upwards -- five items, ``limit=10, offset=-1`` said has_next with a next
    offset of 0, sending the caller back through what it had just been handed.
    Both are refused now, in the words every other listing here uses, which are
    also the words the TypeScript surfaces use.
    """

    FIVE = [{"id": f"d{i}", "hid": i, "visible": True, "deleted": False} for i in range(5)]

    def test_a_negative_offset_is_refused(self, mock_galaxy_instance):
        with (
            patch.dict(galaxy_state, {"connected": True, "gi": mock_galaxy_instance}),
            galaxy_contents(self.FIVE),
        ):
            with pytest.raises(ValueError) as caught:
                get_history_contents_fn("test_history_1", limit=10, offset=-1)

        assert str(caught.value) == "offset must be 0 or greater (got -1)"

    def test_a_zero_limit_is_refused(self, mock_galaxy_instance):
        with (
            patch.dict(galaxy_state, {"connected": True, "gi": mock_galaxy_instance}),
            galaxy_contents(self.FIVE),
        ):
            with pytest.raises(ValueError) as caught:
                get_history_contents_fn("test_history_1", limit=0)

        assert str(caught.value) == "limit must be at least 1 (got 0)"

    def test_the_smallest_window_there_is_still_works(self, mock_galaxy_instance):
        with (
            patch.dict(galaxy_state, {"connected": True, "gi": mock_galaxy_instance}),
            galaxy_contents(self.FIVE),
        ):
            result = get_history_contents_fn("test_history_1", limit=1, offset=0)

        assert result.count == 1
        assert result.pagination.limit == 1
        assert result.pagination.offset == 0
        assert result.pagination.has_next is True
        assert result.pagination.next_offset == 1

    def test_no_ceiling_here_because_this_server_does_not_cap_this_tool(self, mock_galaxy_instance):
        with (
            patch.dict(galaxy_state, {"connected": True, "gi": mock_galaxy_instance}),
            galaxy_contents(self.FIVE),
        ):
            result = get_history_contents_fn("test_history_1", limit=100_000)

        assert result.count == 5

    @pytest.mark.parametrize("field", ["limit", "offset"])
    def test_a_fractional_window_never_reaches_the_tool(self, field):
        """The third refusal, and this server's is the schema's rather than the body's.

        ``_validate_pagination`` never sees a float: the parameters are typed ``int``
        and pydantic turns 1.5 away at the tool boundary, before ``ensure_connected``
        and before any window arithmetic. The TypeScript surfaces declare the same
        integer parameters and refuse it at the same place, so the two agree on which
        windows exist -- they word the refusal differently, which is the failure
        envelope that is still to be aligned. Written down because the release notes
        now claim exactly this.
        """
        from fastmcp import Client
        from fastmcp.exceptions import ToolError

        from galaxy_mcp.server import mcp

        async def _dispatch():
            async with Client(mcp) as client:
                return await client.call_tool(
                    "get_history_contents", {"history_id": "test_history_1", field: 1.5}
                )

        with pytest.raises(ToolError) as caught:
            asyncio.run(_dispatch())

        message = str(caught.value)
        assert field in message
        assert "Input should be a valid integer, got a number with a fractional part" in message


class TestBothHistoryListingsKeepTheirNumbers:
    """Only the sentence was supposed to move onto the shared helper.

    The numbers either listing reports are still the ones the hand-written blocks
    computed: a total that is the size of the set being paged, has_next from the
    window, and offsets that step by the limit. This walks a grid of windows over
    both tools and checks every field against that arithmetic, written out here
    rather than imported, so a change to the helper has to answer for it.

    The grid is non-negative on purpose, and that is now a precondition rather
    than a choice of examples: the arithmetic written out below holds for a window
    that starts at or after zero and asks for at least one item, and both tools
    refuse anything else outright. A window from outside it has no correct answer
    to compare against.
    """

    @staticmethod
    def _expected(total, limit, offset):
        """What the hand-written pagination blocks computed, spelled out."""
        has_next = (offset + limit) < total
        has_previous = offset > 0
        return {
            "total_items": total,
            "has_next": has_next,
            "has_previous": has_previous,
            "next_offset": offset + limit if has_next else None,
            "previous_offset": max(0, offset - limit) if has_previous else None,
        }

    @staticmethod
    def _seen(pagination):
        return {
            "total_items": pagination.total_items,
            "has_next": pagination.has_next,
            "has_previous": pagination.has_previous,
            "next_offset": pagination.next_offset,
            "previous_offset": pagination.previous_offset,
        }

    GRID = [
        (25, 10, 0),
        (25, 10, 10),
        (25, 10, 20),
        (25, 10, 30),
        (25, 25, 0),
        (5, 10, 0),
        (5, 10, 50),
        (1, 1, 0),
        (1, 1, 1),
        (0, 10, 0),
    ]

    def test_get_histories(self):
        for total, limit, offset in self.GRID:
            everything = [{"id": f"h{i}", "name": "same"} for i in range(total)]
            with galaxy_histories(everything):
                plain = get_histories_fn(limit=limit, offset=offset)
                filtered = get_histories_fn(limit=limit, offset=offset, name="same")

            expected = self._expected(total, limit, offset)
            assert self._seen(plain.pagination) == expected, (total, limit, offset)
            # And a name every history carries pages exactly like no name at all.
            assert self._seen(filtered.pagination) == expected, (total, limit, offset)

    def test_get_histories_with_a_name_only_some_histories_carry(self):
        everything = [
            {"id": f"h{i}", "name": "pick" if i % 8 == 0 else f"History {i}"} for i in range(25)
        ]
        matches = 4  # i = 0, 8, 16, 24

        for limit, offset in [(2, 0), (2, 2), (2, 4), (10, 0), (1, 3)]:
            with galaxy_histories(everything):
                result = get_histories_fn(limit=limit, offset=offset, name="pick")

            # The set being paged is the matching one, so the arithmetic is the same
            # arithmetic over a total of four.
            assert self._seen(result.pagination) == self._expected(matches, limit, offset), (
                limit,
                offset,
            )
            assert result.count == len(result.data)
            assert all(h["name"] == "pick" for h in result.data)

    def test_get_history_contents(self, mock_galaxy_instance):
        from tests.test_helpers import get_history_contents_fn

        for total, limit, offset in self.GRID:
            contents = [
                {"id": f"d{i}", "hid": i, "visible": True, "deleted": False} for i in range(total)
            ]
            with (
                patch.dict(galaxy_state, {"connected": True, "gi": mock_galaxy_instance}),
                galaxy_contents(contents),
            ):
                result = get_history_contents_fn("test_history_1", limit=limit, offset=offset)

            assert self._seen(result.pagination) == self._expected(total, limit, offset), (
                total,
                limit,
                offset,
            )


class TestGetHistoryContentsAsGalaxyPagesIt:
    """Galaxy filters, sorts, windows and counts; the tool shapes and budgets the page."""

    @pytest.mark.parametrize(
        ("order", "sent"),
        [
            ("hid-asc", "hid-asc"),
            ("hid-dsc", "hid-dsc"),
            ("name-asc", "name-asc,hid-asc"),
            ("create_time-dsc", "create_time-dsc,hid-asc"),
        ],
    )
    def test_a_sort_on_a_shared_key_goes_out_with_hid_behind_it(
        self, mock_galaxy_instance, order, sent
    ):
        """Galaxy orders by exactly the keys named, so a sort on name alone can put the
        same item on two pages; hid behind it makes every page stable."""
        rows = [
            {"id": "a", "hid": 2, "name": "same", "create_time": "t", "visible": True},
            {"id": "b", "hid": 1, "name": "same", "create_time": "t", "visible": True},
        ]
        with (
            patch.dict(galaxy_state, {"connected": True, "gi": mock_galaxy_instance}),
            galaxy_contents(rows) as asked,
        ):
            result = get_history_contents_fn("test_history_1", order=order)
        assert asked[0]["params"]["order"] == sent
        if order.endswith("-asc"):
            assert [row["id"] for row in result.data["contents"]] == ["b", "a"]

    def test_an_order_outside_the_documented_ones_is_refused_before_anything_is_sent(
        self, mock_galaxy_instance
    ):
        with (
            patch.dict(galaxy_state, {"connected": True, "gi": mock_galaxy_instance}),
            galaxy_contents([]) as asked,
        ):
            with pytest.raises(ValueError) as caught:
                get_history_contents_fn("test_history_1", order="hid")

        assert str(caught.value) == (
            "order must be one of hid-asc, hid-dsc, create_time-asc, create_time-dsc, "
            "update_time-asc, update_time-dsc, name-asc, name-dsc, extension-asc, "
            "extension-dsc, size-asc, size-dsc (got 'hid')"
        )
        assert asked == []

    def test_a_page_over_budget_continues_from_the_first_item_it_did_not_return(
        self, mock_galaxy_instance
    ):
        rows = [
            {"id": f"d{i}", "hid": i, "name": "n" * 2000, "visible": True, "deleted": False}
            for i in range(60)
        ]
        with (
            patch.dict(galaxy_state, {"connected": True, "gi": mock_galaxy_instance}),
            galaxy_contents(rows),
        ):
            result = get_history_contents_fn("test_history_1", limit=50)

        returned = result.pagination.returned_items
        assert 0 < returned < 50
        assert result.pagination.total_items == 60
        assert result.pagination.next_offset == returned
        assert result.data["contents"][-1]["hid"] == returned - 1
        assert "cut short to fit the output budget" in result.pagination.helper_text
