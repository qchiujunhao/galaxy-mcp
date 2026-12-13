"""Purpose notes: run_tool's and create_history's purpose, and update_purpose."""

from unittest.mock import MagicMock, patch

import pytest
from bioblend import ConnectionError as BioblendConnectionError

from .test_helpers import (
    create_history_fn,
    galaxy_state,
    run_tool_fn,
    update_purpose_fn,
)

NOTE = "AI assistant: Check read quality before trimming"


def _reply(body):
    """A requests.Response for a GET made with make_get_request."""
    response = MagicMock()
    response.json.return_value = body
    return response


def _connected(gi):
    return patch.dict(galaxy_state, {"connected": True, "gi": gi})


# A FastQC run mapped over a one-sample list: two datasets and the two collections that
# gather them. FastQC has no collection output of its own.
MAPPED_FASTQC = {
    "jobs": [{"id": "j1"}],
    "outputs": [{"id": "d1"}, {"id": "d2"}, {"id": "d1"}],
    "output_collections": [],
    "implicit_collections": [{"id": "c1"}, {"id": "c2"}],
}


def _kept(ids):
    return [{"id": item_id, "annotation": NOTE} for item_id in ids]


class TestRunToolPurpose:
    def test_before_27_only_the_datasets_keep_the_purpose(self, mock_galaxy_instance):
        mock_galaxy_instance.tools.run_tool.return_value = MAPPED_FASTQC
        mock_galaxy_instance.url = "https://galaxy.test/api"
        mock_galaxy_instance.make_put_request.return_value = _kept(["d1", "d2"])
        # Galaxy before 27.0 drops a collection's annotation and reports nothing changed.
        mock_galaxy_instance.histories.update_dataset_collection.return_value = {}
        with _connected(mock_galaxy_instance):
            result = run_tool_fn(
                "h1", "fastqc", {}, purpose="  Check read quality before trimming "
            )
        mock_galaxy_instance.make_put_request.assert_called_once_with(
            "https://galaxy.test/api/histories/h1/contents",
            payload={
                "items": [
                    {"history_content_type": "dataset", "id": "d1"},
                    {"history_content_type": "dataset", "id": "d2"},
                ],
                "annotation": NOTE,
            },
            params={"keys": "id,annotation"},
        )
        calls = mock_galaxy_instance.histories.update_dataset_collection.call_args_list
        assert [c.args for c in calls] == [("h1", "c1"), ("h1", "c2")]
        assert result.message.endswith(". Purpose saved on 2 output(s).")

    def test_from_27_the_collections_keep_it_too(self, mock_galaxy_instance):
        mock_galaxy_instance.tools.run_tool.return_value = MAPPED_FASTQC
        mock_galaxy_instance.make_put_request.return_value = _kept(["d1", "d2"])
        mock_galaxy_instance.histories.update_dataset_collection.return_value = {"annotation": NOTE}
        with _connected(mock_galaxy_instance):
            result = run_tool_fn("h1", "fastqc", {}, purpose="Check read quality before trimming")
        assert result.message.endswith(". Purpose saved on 4 output(s).")

    def test_one_request_reaches_every_dataset(self, mock_galaxy_instance):
        outputs = [{"id": f"d{n}"} for n in range(150)]
        mock_galaxy_instance.tools.run_tool.return_value = {"outputs": outputs}
        mock_galaxy_instance.make_put_request.return_value = _kept(o["id"] for o in outputs)
        with _connected(mock_galaxy_instance):
            result = run_tool_fn("h1", "fastqc", {}, purpose="Check read quality before trimming")
        assert mock_galaxy_instance.make_put_request.call_count == 1
        assert "Purpose saved on 150 output(s)." in result.message

    def test_a_purpose_that_fails_does_not_fail_the_run(self, mock_galaxy_instance):
        mock_galaxy_instance.tools.run_tool.return_value = {"outputs": [{"id": "d1"}]}
        mock_galaxy_instance.make_put_request.side_effect = RuntimeError("403")
        with _connected(mock_galaxy_instance):
            result = run_tool_fn("h1", "fastqc", {}, purpose="QC")
        assert result.success is True
        assert result.message.endswith(". The purpose could not be saved on the outputs.")

    def test_without_a_purpose_nothing_is_annotated(self, mock_galaxy_instance):
        mock_galaxy_instance.tools.run_tool.return_value = {"outputs": [{"id": "d1"}]}
        with _connected(mock_galaxy_instance):
            result = run_tool_fn("h1", "fastqc", {})
        mock_galaxy_instance.make_put_request.assert_not_called()
        assert "urpose" not in result.message

    @pytest.mark.parametrize("purpose", ["", "   "])
    def test_an_empty_purpose_means_none(self, mock_galaxy_instance, purpose):
        mock_galaxy_instance.tools.run_tool.return_value = {"outputs": [{"id": "d1"}]}
        with _connected(mock_galaxy_instance):
            result = run_tool_fn("h1", "fastqc", {}, purpose=purpose)
        mock_galaxy_instance.make_put_request.assert_not_called()
        assert "urpose" not in result.message

    @pytest.mark.parametrize(
        "purpose", ["two\nlines", "two\u2028lines", "two\u2029paragraphs", "x" * 301]
    )
    def test_refuses_a_purpose_that_is_not_one_short_paragraph(self, mock_galaxy_instance, purpose):
        with _connected(mock_galaxy_instance), pytest.raises(ValueError) as err:
            run_tool_fn("h1", "fastqc", {}, purpose=purpose)
        assert str(err.value) == (
            "purpose must be one paragraph of 1 to 300 characters, without line breaks. "
            "Nothing was sent to Galaxy."
        )
        mock_galaxy_instance.tools.run_tool.assert_not_called()


class TestCreateHistoryPurpose:
    def test_writes_the_annotation_after_creating(self, mock_galaxy_instance):
        mock_galaxy_instance.histories.create_history.return_value = {
            "id": "h9",
            "name": "A",
            "annotation": None,
        }
        mock_galaxy_instance.histories.update_history.return_value = {
            "id": "h9",
            "name": "A",
            "annotation": "AI assistant: RNA-seq of sample A",
        }
        with _connected(mock_galaxy_instance):
            result = create_history_fn("A", purpose="RNA-seq of sample A")
        mock_galaxy_instance.histories.update_history.assert_called_once_with(
            "h9", annotation="AI assistant: RNA-seq of sample A"
        )
        assert result.data["annotation"] == "AI assistant: RNA-seq of sample A"
        assert result.message == "Created history 'A'. Purpose saved as its annotation."

    def test_a_failed_annotation_keeps_the_history(self, mock_galaxy_instance):
        mock_galaxy_instance.histories.create_history.return_value = {"id": "h9", "name": "A"}
        mock_galaxy_instance.histories.update_history.side_effect = RuntimeError("500")
        with _connected(mock_galaxy_instance):
            result = create_history_fn("A", purpose="RNA-seq of sample A")
        assert result.success is True
        assert result.data["id"] == "h9"
        assert result.message == (
            "Created history 'A'. The purpose could not be saved as its annotation."
        )

    @pytest.mark.parametrize("purpose", [None, "", "  "])
    def test_without_a_purpose_the_message_is_unchanged(self, mock_galaxy_instance, purpose):
        mock_galaxy_instance.histories.create_history.return_value = {"id": "h9", "name": "A"}
        with _connected(mock_galaxy_instance):
            result = create_history_fn("A", purpose=purpose)
        mock_galaxy_instance.histories.update_history.assert_not_called()
        assert result.message == "Created history 'A'"


class TestUpdatePurpose:
    def test_rewrites_the_history_note_it_wrote(self, mock_galaxy_instance):
        mock_galaxy_instance.histories.show_history.return_value = {
            "annotation": "AI assistant: old plan"
        }
        with _connected(mock_galaxy_instance):
            result = update_purpose_fn("h1", "Found 3 variants")
        mock_galaxy_instance.histories.update_history.assert_called_once_with(
            "h1", annotation="AI assistant: Found 3 variants"
        )
        assert result.data == {"updated": [{"src": "history", "id": "h1"}], "unchanged": []}
        assert result.message == "Updated 1 purpose(s)."

    def test_leaves_a_note_a_person_wrote(self, mock_galaxy_instance):
        mock_galaxy_instance.histories.show_history.return_value = {"annotation": "Mine"}
        with _connected(mock_galaxy_instance), pytest.raises(ValueError) as err:
            update_purpose_fn("h1", "Found 3 variants")
        mock_galaxy_instance.histories.update_history.assert_not_called()
        assert str(err.value) == (
            "No purpose was updated. history h1: Its annotation was not written by these tools."
        )

    def test_a_refused_history_fails_as_update_history_does(self, mock_galaxy_instance):
        mock_galaxy_instance.histories.show_history.side_effect = BioblendConnectionError(
            "Unexpected HTTP status code: 403", body="{}", status_code=403
        )
        with _connected(mock_galaxy_instance), pytest.raises(ValueError) as err:
            update_purpose_fn("h1", "Found 3 variants")
        mock_galaxy_instance.histories.update_history.assert_not_called()
        assert str(err.value) == (
            "Update purpose failed: Unexpected HTTP status code: 403: {} "
            "(Permission denied - check your account permissions)"
        )

    def test_rewrites_dataset_notes_and_reports_the_rest(self, mock_galaxy_instance):
        def show(history_id, dataset_id):
            if dataset_id == "d3":
                raise BioblendConnectionError("gone", body="{}", status_code=404)
            return {"annotation": {"d1": None, "d2": "Mine"}[dataset_id]}

        mock_galaxy_instance.histories.show_dataset.side_effect = show
        with _connected(mock_galaxy_instance):
            result = update_purpose_fn("h1", "Trimmed reads", dataset_ids=["d1", "d2", "d3", "d1"])
        mock_galaxy_instance.histories.update_dataset.assert_called_once_with(
            "h1", "d1", annotation="AI assistant: Trimmed reads"
        )
        assert result.data == {
            "updated": [{"src": "hda", "id": "d1"}],
            "unchanged": [
                {
                    "src": "hda",
                    "id": "d2",
                    "reason": "Its annotation was not written by these tools.",
                },
                {
                    "src": "hda",
                    "id": "d3",
                    "reason": "Galaxy did not return the dataset in this history (HTTP 404).",
                },
            ],
        }
        assert result.message == "Updated 1 purpose(s). Left 2 unchanged; see data.unchanged."

    def test_a_dataset_galaxy_did_not_change_is_unchanged(self, mock_galaxy_instance):
        # Galaxy answers {} to the PUT for a dataset from another history.
        mock_galaxy_instance.histories.show_dataset.return_value = {"annotation": None}
        mock_galaxy_instance.histories.update_dataset.side_effect = (
            lambda history_id, dataset_id, **_: (
                {"id": dataset_id, "annotation": "AI assistant: Trimmed reads"}
                if dataset_id == "d1"
                else {}
            )
        )
        with _connected(mock_galaxy_instance):
            result = update_purpose_fn("h1", "Trimmed reads", dataset_ids=["d1", "d9"])
        assert result.data == {
            "updated": [{"src": "hda", "id": "d1"}],
            "unchanged": [{"src": "hda", "id": "d9", "reason": "It is not in this history."}],
        }

    @pytest.mark.parametrize("dataset_ids", [[], [f"d{n}" for n in range(101)]])
    def test_refuses_an_empty_or_long_dataset_list(self, mock_galaxy_instance, dataset_ids):
        with _connected(mock_galaxy_instance), pytest.raises(ValueError) as err:
            update_purpose_fn("h1", "x", dataset_ids=dataset_ids)
        assert str(err.value) == (
            "dataset_ids and collection_ids must name 1 to 100 items together, or be left "
            "out to rewrite the history's purpose. Nothing was sent to Galaxy."
        )

    def test_writes_nothing_where_galaxy_did_not_return_the_annotation(self, mock_galaxy_instance):
        mock_galaxy_instance.histories.show_history.return_value = {"id": "h1"}
        with _connected(mock_galaxy_instance), pytest.raises(ValueError) as err:
            update_purpose_fn("h1", "Found 3 variants")
        mock_galaxy_instance.histories.update_history.assert_not_called()
        assert str(err.value) == (
            "No purpose was updated. history h1: Galaxy did not return its current annotation."
        )

        mock_galaxy_instance.histories.show_dataset.side_effect = lambda history_id, dataset_id: (
            {"id": "d1", "annotation": None} if dataset_id == "d1" else {"id": dataset_id}
        )
        mock_galaxy_instance.histories.update_dataset.return_value = {"id": "d1"}
        mock_galaxy_instance.make_get_request.return_value = _reply({"id": "c1"})
        with _connected(mock_galaxy_instance):
            result = update_purpose_fn("h1", "QC", dataset_ids=["d1", "d2"], collection_ids=["c1"])
        mock_galaxy_instance.histories.update_dataset.assert_called_once_with(
            "h1", "d1", annotation="AI assistant: QC"
        )
        mock_galaxy_instance.histories.update_dataset_collection.assert_not_called()
        assert result.data == {
            "updated": [{"src": "hda", "id": "d1"}],
            "unchanged": [
                {
                    "src": "hda",
                    "id": "d2",
                    "reason": "Galaxy did not return its current annotation.",
                },
                {
                    "src": "hdca",
                    "id": "c1",
                    "reason": (
                        "Galaxy did not return its current annotation; a collection has one "
                        "from Galaxy 27.0."
                    ),
                },
            ],
        }

    @pytest.mark.parametrize(
        ("history_id", "ids", "sentence"),
        [
            ("", {}, "history_id must not be empty."),
            (" ", {"dataset_ids": ["d1"]}, "history_id must not be empty."),
            (
                "h1",
                {"dataset_ids": ["d1", ""]},
                "dataset_ids and collection_ids must not hold an empty id.",
            ),
            (
                "h1",
                {"collection_ids": [" "]},
                "dataset_ids and collection_ids must not hold an empty id.",
            ),
        ],
    )
    def test_refuses_an_empty_id_before_asking_galaxy(
        self, mock_galaxy_instance, history_id, ids, sentence
    ):
        with _connected(mock_galaxy_instance), pytest.raises(ValueError) as err:
            update_purpose_fn(history_id, "x", **ids)
        assert str(err.value) == f"{sentence} Nothing was sent to Galaxy."
        mock_galaxy_instance.histories.show_history.assert_not_called()
        mock_galaxy_instance.histories.show_dataset.assert_not_called()
        mock_galaxy_instance.make_get_request.assert_not_called()

    def test_one_limit_per_target(self, mock_galaxy_instance):
        with _connected(mock_galaxy_instance), pytest.raises(ValueError) as err:
            update_purpose_fn("h1", "x" * 1001)
        assert "1 to 1000 characters" in str(err.value)
        with _connected(mock_galaxy_instance), pytest.raises(ValueError) as err:
            update_purpose_fn("h1", "x" * 301, collection_ids=["c1"])
        assert "1 to 300 characters" in str(err.value)

    def test_says_which_of_a_dataset_and_collection_sharing_an_id_was_updated(
        self, mock_galaxy_instance
    ):
        # Datasets and collections are numbered apart, so both can be encoded as "x1".
        mock_galaxy_instance.histories.show_dataset.return_value = {"annotation": None}
        mock_galaxy_instance.histories.update_dataset.return_value = {"id": "x1"}
        mock_galaxy_instance.make_get_request.return_value = _reply({"annotation": "Mine"})
        with _connected(mock_galaxy_instance):
            result = update_purpose_fn("h1", "QC", dataset_ids=["x1"], collection_ids=["x1"])
        assert result.data == {
            "updated": [{"src": "hda", "id": "x1"}],
            "unchanged": [
                {
                    "src": "hdca",
                    "id": "x1",
                    "reason": "Its annotation was not written by these tools.",
                }
            ],
        }

    def test_leaves_an_item_from_another_history(self, mock_galaxy_instance):
        mock_galaxy_instance.make_get_request.return_value = _reply(
            {
                "history_id": "h2",
                "annotation": None,
            }
        )
        with _connected(mock_galaxy_instance), pytest.raises(ValueError) as err:
            update_purpose_fn("h1", "Trimmed reads", collection_ids=["c1"])
        mock_galaxy_instance.histories.update_dataset_collection.assert_not_called()
        assert str(err.value) == "No purpose was updated. hdca c1: It is not in this history."

    def test_a_collection_counts_only_when_galaxy_keeps_it(self, mock_galaxy_instance):
        mock_galaxy_instance.make_get_request.return_value = _reply({"annotation": None})
        # From 27.0 Galaxy answers with the annotation; before, it drops it and answers {}.
        mock_galaxy_instance.histories.update_dataset_collection.side_effect = (
            lambda history_id, collection_id, **_: (
                {"annotation": "AI assistant: Trimmed reads"} if collection_id == "c1" else {}
            )
        )
        with _connected(mock_galaxy_instance):
            result = update_purpose_fn("h1", "Trimmed reads", collection_ids=["c1", "c2"])
        mock_galaxy_instance.make_get_request.assert_called_with(
            f"{mock_galaxy_instance.url}/histories/h1/contents/dataset_collections/c2",
            params={"view": "collection"},
        )
        assert result.data == {
            "updated": [{"src": "hdca", "id": "c1"}],
            "unchanged": [
                {
                    "src": "hdca",
                    "id": "c2",
                    "reason": "Galaxy did not keep it; a collection keeps one from Galaxy 27.0.",
                }
            ],
        }
