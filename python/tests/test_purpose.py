"""Purpose notes: run_tool's and create_history's purpose, and update_purpose."""

from unittest.mock import patch

import pytest

from .test_helpers import (
    create_history_fn,
    galaxy_state,
    run_tool_fn,
    update_purpose_fn,
)

NOTE = "AI assistant: Check read quality before trimming"


def _connected(gi):
    return patch.dict(galaxy_state, {"connected": True, "gi": gi})


class TestRunToolPurpose:
    def test_annotates_the_outputs_and_collections_galaxy_reports(self, mock_galaxy_instance):
        mock_galaxy_instance.tools.run_tool.return_value = {
            "jobs": [{"id": "j1"}],
            "outputs": [{"id": "d1"}, {"id": "d2"}, {"id": "d1"}],
            "output_collections": [{"id": "c1"}],
            "implicit_collections": [{"id": "c2"}],
        }
        mock_galaxy_instance.histories.update_dataset_collection.side_effect = [
            {"annotation": NOTE},
            {},  # Galaxy before 27.0 drops the annotation and reports nothing changed
        ]
        with _connected(mock_galaxy_instance):
            result = run_tool_fn(
                "h1", "fastqc", {}, purpose="  Check read quality before trimming "
            )
        updates = mock_galaxy_instance.histories.update_dataset.call_args_list
        assert [c.args for c in updates] == [("h1", "d1"), ("h1", "d2")]
        assert all(c.kwargs == {"annotation": NOTE} for c in updates)
        assert result.message.endswith(". Purpose saved on 3 output(s).")

    def test_a_note_that_fails_does_not_fail_the_run(self, mock_galaxy_instance):
        mock_galaxy_instance.tools.run_tool.return_value = {"outputs": [{"id": "d1"}]}
        mock_galaxy_instance.histories.update_dataset.side_effect = RuntimeError("403")
        with _connected(mock_galaxy_instance):
            result = run_tool_fn("h1", "fastqc", {}, purpose="QC")
        assert result.success is True
        assert result.message.endswith(". The purpose could not be saved on the outputs.")

    def test_caps_the_datasets_annotated(self, mock_galaxy_instance):
        mock_galaxy_instance.tools.run_tool.return_value = {
            "outputs": [{"id": f"d{n}"} for n in range(150)]
        }
        with _connected(mock_galaxy_instance):
            result = run_tool_fn("h1", "fastqc", {}, purpose="QC")
        assert mock_galaxy_instance.histories.update_dataset.call_count == 100
        assert "Purpose saved on 100 output(s)." in result.message

    def test_without_a_purpose_nothing_is_annotated(self, mock_galaxy_instance):
        mock_galaxy_instance.tools.run_tool.return_value = {"outputs": [{"id": "d1"}]}
        with _connected(mock_galaxy_instance):
            result = run_tool_fn("h1", "fastqc", {})
        mock_galaxy_instance.histories.update_dataset.assert_not_called()
        assert "urpose" not in result.message

    @pytest.mark.parametrize("purpose", ["", "   ", "two\nlines", "x" * 301])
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

    def test_without_a_purpose_the_message_is_unchanged(self, mock_galaxy_instance):
        mock_galaxy_instance.histories.create_history.return_value = {"id": "h9", "name": "A"}
        with _connected(mock_galaxy_instance):
            result = create_history_fn("A")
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
        assert result.data == {"updated": ["h1"], "unchanged": []}
        assert result.message == "Updated 1 note(s)."

    def test_leaves_a_note_a_person_wrote(self, mock_galaxy_instance):
        mock_galaxy_instance.histories.show_history.return_value = {"annotation": "Mine"}
        with _connected(mock_galaxy_instance), pytest.raises(ValueError) as err:
            update_purpose_fn("h1", "Found 3 variants")
        mock_galaxy_instance.histories.update_history.assert_not_called()
        assert str(err.value) == (
            "No note was updated. h1: Its note was not written by these tools."
        )

    def test_rewrites_dataset_notes_and_reports_the_rest(self, mock_galaxy_instance):
        def show(history_id, dataset_id):
            if dataset_id == "d3":
                raise RuntimeError("404")
            return {"annotation": {"d1": None, "d2": "Mine"}[dataset_id]}

        mock_galaxy_instance.histories.show_dataset.side_effect = show
        with _connected(mock_galaxy_instance):
            result = update_purpose_fn("h1", "Trimmed reads", dataset_ids=["d1", "d2", "d3", "d1"])
        mock_galaxy_instance.histories.update_dataset.assert_called_once_with(
            "h1", "d1", annotation="AI assistant: Trimmed reads"
        )
        assert result.data == {
            "updated": ["d1"],
            "unchanged": [
                {"id": "d2", "reason": "Its note was not written by these tools."},
                {"id": "d3", "reason": "Galaxy did not return the dataset in this history."},
            ],
        }
        assert result.message == "Updated 1 note(s). Left 2 unchanged; see data.unchanged."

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
            "updated": ["d1"],
            "unchanged": [{"id": "d9", "reason": "It is not in this history."}],
        }

    @pytest.mark.parametrize("dataset_ids", [[], [f"d{n}" for n in range(101)]])
    def test_refuses_an_empty_or_long_dataset_list(self, mock_galaxy_instance, dataset_ids):
        with _connected(mock_galaxy_instance), pytest.raises(ValueError) as err:
            update_purpose_fn("h1", "x", dataset_ids=dataset_ids)
        assert str(err.value) == (
            "dataset_ids must name 1 to 100 datasets, or be left out to rewrite the "
            "history's note. Nothing was sent to Galaxy."
        )

    def test_refuses_a_long_purpose(self, mock_galaxy_instance):
        with _connected(mock_galaxy_instance), pytest.raises(ValueError) as err:
            update_purpose_fn("h1", "x" * 1001)
        assert "1 to 1000 characters" in str(err.value)
