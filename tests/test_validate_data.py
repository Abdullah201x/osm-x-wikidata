"""
Tests for pipeline/validate_data.py
Verifies dataset shrink guard, schema validation, and error reporting.
"""

import json
import pytest
import pipeline.validate_data as vd
from pipeline.linkable import derive_linkable
from pipeline.validate_data import (
    validate_forward_dataset,
    validate_reverse_dataset,
    validate_all_datasets,
)


def test_validate_forward_dataset_valid(tmp_path):
    """Verify forward dataset validation passes on valid 15-element rows."""
    file_path = tmp_path / "valid.json"
    valid_data = {
        "country": "BH",
        "items": [
            [270500, 26.25, 50.60, 1, 1, "المنامة", "Manama", "Q515", "n123", "", "", "", "", "", ""]
        ]
    }
    file_path.write_text(json.dumps(valid_data), encoding="utf-8")

    errors, count = validate_forward_dataset("BH", str(file_path))
    assert errors == []
    assert count == 1


def test_validate_forward_dataset_broken_schema(tmp_path):
    """Verify forward dataset validation catches rows with incorrect element count."""
    file_path = tmp_path / "invalid_schema.json"
    invalid_data = {
        "country": "BH",
        "items": [
            [270500, 26.25, 50.60]  # Only 3 elements instead of 15
        ]
    }
    file_path.write_text(json.dumps(invalid_data), encoding="utf-8")

    errors, count = validate_forward_dataset("BH", str(file_path))
    assert len(errors) > 0
    assert "15-element list" in errors[0]


def test_validate_forward_dataset_empty_records(tmp_path):
    """Verify empty dataset triggers an error."""
    file_path = tmp_path / "empty.json"
    file_path.write_text(json.dumps({"country": "BH", "items": []}), encoding="utf-8")

    errors, count = validate_forward_dataset("BH", str(file_path))
    assert any("empty" in e for e in errors)
    assert count == 0


def test_validate_reverse_dataset_valid(tmp_path):
    """Verify reverse dataset validation passes on valid QA anomalies."""
    file_path = tmp_path / "reverse_valid.json"
    valid_data = {
        "country": "BH",
        "items": [
            {
                "osm_type": "n",
                "osm_id": 12345,
                "qid": "Q999",
                "kind": "missing_backlink",
                "confidence": 0.85,
                "reasons": ["High confidence match"]
            }
        ]
    }
    file_path.write_text(json.dumps(valid_data), encoding="utf-8")

    errors, count = validate_reverse_dataset("BH", str(file_path))
    assert errors == []
    assert count == 1


def test_validate_reverse_dataset_missing_keys(tmp_path):
    """Verify reverse dataset validation catches missing required QA keys."""
    file_path = tmp_path / "reverse_missing_keys.json"
    invalid_data = {
        "country": "BH",
        "items": [
            {
                "osm_type": "n",
                "osm_id": 12345
                # Missing qid, kind, confidence, reasons
            }
        ]
    }
    file_path.write_text(json.dumps(invalid_data), encoding="utf-8")

    errors, count = validate_reverse_dataset("BH", str(file_path))
    assert len(errors) > 0
    assert "missing required QA keys" in errors[0]


def test_validate_all_datasets_on_committed_repo():
    """Verify the real committed repo datasets all pass validate_all_datasets."""
    errors = validate_all_datasets()
    assert errors == [], f"Committed datasets failed validation: {errors}"


def _forward(cc, linked, total=1000):
    rows = [[i + 1, 26.0, 50.5, 1, 2 if i < linked else 0] + [""] * 10 for i in range(total)]
    counts = {"total": total, "missing": total - linked, "candidates": 0, "linked": linked}
    return {"country": cc.upper(), "counts": counts, "items": rows}


def _reverse(cc, missing_qid=0, total=1000, tagged=2000, unverified=0):
    rows = [
        {"osm_type": "n", "osm_id": i + 1, "qid": "Q1", "confidence": 1.0, "reasons": [],
         "kind": "broken_osm_tag" if i < missing_qid else "missing_backlink",
         "subkind": "missing_qid" if i < missing_qid else "high_confidence"}
        for i in range(total)
    ]
    counts = {"broken_osm_tag": missing_qid, "missing_backlink": total - missing_qid, "conflict": 0, "review_gap": 0,
              "total_tagged": tagged, "unverified": unverified}
    return {"country": cc.upper(), "counts": counts, "items": rows}


@pytest.fixture
def run_all(tmp_path, monkeypatch):
    """Runs validate_all_datasets() with the same old/new datasets for every country."""
    def run(old, new, old_reverse={}, new_reverse={}):
        def files(linked, missing_qid, reverse):
            out = {}
            for cc in (c.lower() for c in vd.GCC_COUNTRIES):
                out[f"data/{cc}.json"] = _forward(cc, linked)
                out[f"data/{cc}_linkable.json"] = derive_linkable(out[f"data/{cc}.json"])
                out[f"data/reverse_{cc}.json"] = _reverse(cc, missing_qid, **reverse)
            return out

        (tmp_path / "data").mkdir(exist_ok=True)
        for rel, data in files(*new, new_reverse).items():
            (tmp_path / rel).write_text(json.dumps(data), encoding="utf-8")
        (tmp_path / "data" / "summary.json").write_text('{"total_items": 1, "countries": {}}', encoding="utf-8")
        committed = files(*old, old_reverse)
        monkeypatch.setattr(vd, "BASE_DIR", str(tmp_path))
        monkeypatch.setattr(vd, "DATA_DIR", str(tmp_path / "data"))
        monkeypatch.setattr(vd, "get_git_file_json", lambda rel: committed.get(rel, {}))
        monkeypatch.setattr(vd, "validate_progress", lambda path: [])
        monkeypatch.setattr(vd, "validate_matcher_metrics", lambda: [])
        return vd.validate_all_datasets()
    return run


def test_linked_collapse_is_blocked_although_the_total_is_unchanged(run_all):
    errors = run_all(old=(900, 0), new=(1, 0))
    assert any("data/bh.json" in e and "linked items" in e for e in errors)
    assert any("data/bh_linkable.json" in e and "drop" in e for e in errors)


@pytest.mark.parametrize("old, new, blocked", [
    (0, 50, True),      # one failed lookup batch
    (3, 400, True),
    (0, 49, False),     # ordinary deletions
    (200, 290, False),  # large count growing steadily
    (400, 3, False),    # old false verdicts disappearing
])
def test_missing_qid_rise_guard(run_all, old, new, blocked):
    errors = run_all(old=(900, old), new=(890, new))
    assert any("missing_qid" in e for e in errors) is blocked
    assert blocked or errors == []


@pytest.mark.parametrize("new_reverse, blocked_by", [
    ({"total": 100}, None),                   # anomalies fixed upstream
    ({"tagged": 1500}, "tagged objects"),     # OSM side lost
    ({"unverified": 500}, "no Wikidata answer"),
])
def test_reverse_guard_measures_inputs_not_anomalies(run_all, new_reverse, blocked_by):
    errors = run_all(old=(900, 0), new=(900, 0), new_reverse=new_reverse)
    if blocked_by:
        assert any("reverse_bh" in e and blocked_by in e for e in errors)
    else:
        assert errors == []


def test_corruption_after_row_200_is_caught(tmp_path):
    path = tmp_path / "x.json"
    data = _forward("bh", 10)
    data["items"][500] = ["broken"]
    path.write_text(json.dumps(data), encoding="utf-8")
    assert any("item 500" in e for e in validate_forward_dataset("bh", str(path))[0])

    data = _reverse("bh")
    data["items"][500] = None
    path.write_text(json.dumps(data), encoding="utf-8")
    assert any("item 500" in e for e in validate_reverse_dataset("bh", str(path))[0])


def test_wrong_country_and_counts_that_disagree_with_rows_are_caught(tmp_path):
    path = tmp_path / "x.json"
    data = _reverse("bh", 5)
    data["country"] = "SA"
    data["counts"]["broken_osm_tag"] = 0
    path.write_text(json.dumps(data), encoding="utf-8")
    errors, _ = validate_reverse_dataset("bh", str(path))
    assert any("country" in e for e in errors)
    assert any("counts.broken_osm_tag" in e for e in errors)

    data = _forward("bh", 10)
    data["counts"]["linked"] = 900
    path.write_text(json.dumps(data), encoding="utf-8")
    assert any("counts.linked" in e for e in validate_forward_dataset("bh", str(path))[0])
