"""
Sanity checks run after the data update pipeline and before anything is committed or published.

Exits non-zero (which blocks CI and stops git publish) when any dataset:
1. Is missing or unreadable.
2. Violates schema (forward 15-element tuples, reverse QA anomaly dicts).
3. Has shrunk suspiciously compared with the last published git commit (MIN_RATIO = 0.8). Reverse QA is
   measured by the tagged objects audited, not by its anomalies, which fall as people fix them.
4. Reports a sharp rise in deleted Wikidata items (reverse QA), which points to a failed lookup.
"""

import json
import os
import subprocess
import sys

# Ensure repository root is on sys.path
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from typing import List, Tuple
from pipeline.config import BASE_DIR, DATA_DIR, GCC_COUNTRIES
from pipeline.linkable import derive_linkable
from pipeline.progress import PROGRESS_FILE, validate_progress
from pipeline.evaluate_matcher import check_metrics

# Minimum fraction of the previously published count a dataset may drop to (20% maximum drop)
MIN_RATIO = 0.8

# Linkable rows include ML candidates, which a matcher change can move a lot; only a collapse is an error.
MIN_LINKABLE_RATIO = 0.5

# Tagged objects Wikidata gave no answer for produce no findings, so a large share means a failed lookup.
MAX_UNVERIFIED_RATIO = 0.2

# A failed Wikidata lookup must never publish as "deleted item, remove the tag". Lookups run 50 QIDs at a
# time, so one bad batch adds about 50 rows. Block only when missing_qid grew by at least that many AND more
# than doubled: single deletions pass, and so does steady growth of an already large count.
MISSING_QID_MIN_RISE = 50
MISSING_QID_MAX_RATIO = 2

REVERSE_KINDS = ("missing_backlink", "broken_osm_tag", "conflict", "review_gap", "missing_tags", "no_item", "brand_tags", "place_issue")

# The public (non-importer) dataset must stay small: every anonymous visitor downloads it.
MAX_LINKABLE_BYTES = {"sa": 2 * 1024 * 1024}
DEFAULT_MAX_LINKABLE_BYTES = 1024 * 1024


def get_git_file_json(rel_path: str) -> dict:
    """Read a JSON file from the HEAD git commit if available."""
    try:
        # Normalize path for git (forward slashes)
        git_path = rel_path.replace("\\", "/")
        out = subprocess.run(
            ["git", "show", f"HEAD:{git_path}"],
            cwd=BASE_DIR,
            capture_output=True,
            text=True,
            encoding="utf-8",
        )
        if out.returncode == 0 and out.stdout.strip():
            return json.loads(out.stdout)
    except Exception:
        pass
    return {}


def _is_number(v) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _check_counts(path: str, counts, actual: dict) -> List[str]:
    """Published counts must agree with the rows (keys the file does not carry are skipped)."""
    if not isinstance(counts, dict):
        return [f"{path}: 'counts' must be an object"]
    return [
        f"{path}: counts.{k} is {counts[k]} but the rows give {n:,}"
        for k, n in actual.items() if k in counts and counts[k] != n
    ]


def _count_linked(data: dict) -> int:
    return sum(1 for it in data.get("items", []) if isinstance(it, list) and len(it) > 4 and it[4] == 2)


def _count_missing_qid(data: dict) -> int:
    return sum(1 for it in data.get("items", []) if isinstance(it, dict) and it.get("subkind") == "missing_qid")


def _load_items(path: str) -> dict:
    """The dataset, or {} when it is unusable (its own validator has already reported that)."""
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) and isinstance(data.get("items"), list) else {}


def validate_forward_dataset(cc: str, path: str) -> Tuple[List[str], int]:
    """Validate schema and structure of a forward dataset (15-element tuples)."""
    errors = []
    if not os.path.exists(path):
        return [f"Forward dataset {path} does not exist"], 0

    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except Exception as e:
        return [f"Forward dataset {path} is not valid JSON: {e}"], 0

    if not isinstance(data, dict):
        return [f"{path}: must be a JSON object"], 0

    if str(data.get("country", "")).upper() != cc.upper():
        errors.append(f"{path}: country '{data.get('country')}' does not match expected '{cc.upper()}'")

    items = data.get("items")
    if not isinstance(items, list):
        errors.append(f"{path}: 'items' must be a list")
        return errors, 0

    count = len(items)
    if count == 0:
        errors.append(f"{path}: 'items' is empty (zero records)")

    # Validate 15-element tuple layout
    for idx, item in enumerate(items):
        if not isinstance(item, list) or len(item) != 15:
            errors.append(f"{path}: item {idx} must be a 15-element list, got length {len(item) if isinstance(item, list) else type(item)}")
            break
        if not isinstance(item[0], int) or item[0] <= 0:
            errors.append(f"{path}: item {idx}[0] must be numeric QID integer > 0, got {item[0]}")
            break
        if not (_is_number(item[1]) and _is_number(item[2])):
            errors.append(f"{path}: item {idx}[1..2] must be numeric coordinates, got {item[1:3]}")
            break
        if item[3] not in (1, 2, 3, 4, 5, 6):
            errors.append(f"{path}: item {idx}[3] must be category 1..6, got {item[3]}")
            break
        if item[4] not in (0, 1, 2):
            errors.append(f"{path}: item {idx}[4] must be status 0..2, got {item[4]}")
            break
    else:
        statuses = [it[4] for it in items]
        errors.extend(_check_counts(path, data.get("counts", {}), {
            "total": count,
            "missing": statuses.count(0),
            "candidates": statuses.count(1),
            "linked": statuses.count(2),
        }))

    return errors, count


def validate_linkable_dataset(cc: str, path: str, full_path: str) -> Tuple[List[str], int]:
    """
    Validate data/<cc>_linkable.json: the import-free public copy of <cc>.json.
    It must contain no status-0 (missing) items, be internally consistent, stay small,
    and equal exactly what derive_linkable() produces from the current full dataset.
    """
    errors, count = validate_forward_dataset(cc, path)
    if not os.path.exists(path):
        return errors, 0

    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except Exception:
        return errors, count  # already reported by validate_forward_dataset

    items = data.get("items", [])
    if any(isinstance(it, list) and len(it) > 4 and it[4] not in (1, 2) for it in items):
        errors.append(f"{path}: contains items that are not status 1 (candidate) or 2 (linked)")

    counts = data.get("counts", {})
    if "missing" in counts:
        errors.append(f"{path}: counts must not expose 'missing'")
    if counts.get("total") != count or counts.get("candidates", 0) + counts.get("linked", 0) != count:
        errors.append(f"{path}: counts {counts} are inconsistent with {count:,} items")

    limit = MAX_LINKABLE_BYTES.get(cc, DEFAULT_MAX_LINKABLE_BYTES)
    size = os.path.getsize(path)
    if size > limit:
        errors.append(f"{path}: {size:,} bytes exceeds the {limit:,} byte budget for the public dataset")

    if os.path.exists(full_path):
        try:
            with open(full_path, "r", encoding="utf-8") as f:
                full = json.load(f)
            if derive_linkable(full) != data:
                errors.append(f"{path}: is stale; regenerate with `python update_data.py --derive-linkable`")
        except Exception as e:
            errors.append(f"{path}: could not compare with {full_path}: {e}")

    return errors, count


def validate_reverse_dataset(cc: str, path: str) -> Tuple[List[str], int]:
    """Validate schema and structure of a reverse QA dataset."""
    errors = []
    if not os.path.exists(path):
        return [f"Reverse dataset {path} does not exist"], 0

    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except Exception as e:
        return [f"Reverse dataset {path} is not valid JSON: {e}"], 0

    if not isinstance(data, dict):
        return [f"{path}: must be a JSON object"], 0

    if str(data.get("country", "")).upper() != cc.upper():
        errors.append(f"{path}: country '{data.get('country')}' does not match expected '{cc.upper()}'")

    items = data.get("items")
    if not isinstance(items, list):
        errors.append(f"{path}: 'items' must be a list")
        return errors, 0

    count = len(items)
    required_keys = {"osm_type", "osm_id", "qid", "kind", "confidence", "reasons"}

    for idx, item in enumerate(items):
        if not isinstance(item, dict) or not required_keys.issubset(item.keys()):
            errors.append(f"{path}: item {idx} missing required QA keys: {required_keys - set(item.keys() if isinstance(item, dict) else [])}")
            break
        if item["osm_type"] not in ("n", "w", "r") or not isinstance(item["osm_id"], int):
            errors.append(f"{path}: item {idx} has a bad OSM reference {item['osm_type']!r} {item['osm_id']!r}")
            break
        if item["kind"] not in REVERSE_KINDS:
            errors.append(f"{path}: item {idx} has an unknown kind {item['kind']!r}")
            break
        if not _is_number(item["confidence"]) or not 0 <= item["confidence"] <= 1:
            errors.append(f"{path}: item {idx} confidence must be 0..1, got {item['confidence']!r}")
            break
    else:
        kinds = [it["kind"] for it in items]
        errors.extend(_check_counts(path, data.get("counts", {}), {k: kinds.count(k) for k in REVERSE_KINDS}))

    return errors, count


def validate_all_datasets() -> List[str]:
    """Runs all checks across forward, reverse, and summary datasets."""
    errors = []
    countries = [c.lower() for c in GCC_COUNTRIES.keys()]

    print("[Validator] Checking GCC forward datasets...")
    for cc in countries:
        rel_path = f"data/{cc}.json"
        full_path = os.path.join(BASE_DIR, rel_path)
        errs, count = validate_forward_dataset(cc, full_path)
        errors.extend(errs)

        # Shrink guard check
        prev_data = get_git_file_json(rel_path)
        prev_count = len(prev_data.get("items", [])) if prev_data else None
        status = "OK"
        if prev_count and count < prev_count * MIN_RATIO:
            errors.append(f"{rel_path}: {count:,} items, down from {prev_count:,} (>20% drop!)")
            status = "SHRUNK"
        # The total also holds unlinked items, so it stays put when the OSM side is lost
        linked, prev_linked = _count_linked(_load_items(full_path)), _count_linked(prev_data)
        if linked < prev_linked * MIN_RATIO:
            errors.append(f"{rel_path}: {linked:,} linked items, down from {prev_linked:,} (>20% drop!)")
            status = "SHRUNK"
        print(f"  [{status}] {rel_path}: {count:,} items" + (f" (was {prev_count:,})" if prev_count else ""))

    print("\n[Validator] Checking GCC linkable (public) datasets...")
    for cc in countries:
        rel_path = f"data/{cc}_linkable.json"
        errs, count = validate_linkable_dataset(
            cc, os.path.join(BASE_DIR, rel_path), os.path.join(BASE_DIR, f"data/{cc}.json")
        )
        prev_count = len(get_git_file_json(rel_path).get("items", []))
        if count < prev_count * MIN_LINKABLE_RATIO:
            errs.append(f"{rel_path}: {count:,} items, down from {prev_count:,} (>50% drop!)")
        errors.extend(errs)
        print(f"  [{'FAIL' if errs else 'OK'}] {rel_path}: {count:,} items")

    print("\n[Validator] Checking GCC reverse QA datasets...")
    for cc in countries:
        rel_path = f"data/reverse_{cc}.json"
        full_path = os.path.join(BASE_DIR, rel_path)
        errs, count = validate_reverse_dataset(cc, full_path)
        errors.extend(errs)

        prev_data = get_git_file_json(rel_path)
        prev_count = len(prev_data.get("items", [])) if prev_data else None
        status = "OK"
        counts = _load_items(full_path).get("counts", {})
        tagged, prev_tagged = counts.get("total_tagged", 0), prev_data.get("counts", {}).get("total_tagged", 0)
        if tagged < prev_tagged * MIN_RATIO:
            errors.append(f"{rel_path}: {tagged:,} tagged objects audited, down from {prev_tagged:,} (>20% drop!)")
            status = "SHRUNK"
        unverified = counts.get("unverified", 0)
        if unverified > tagged * MAX_UNVERIFIED_RATIO:
            errors.append(f"{rel_path}: no Wikidata answer for {unverified:,} of {tagged:,} tagged objects")
            status = "SUSPECT"
        missing, prev_missing = _count_missing_qid(_load_items(full_path)), _count_missing_qid(prev_data)
        if missing - prev_missing >= MISSING_QID_MIN_RISE and missing > prev_missing * MISSING_QID_MAX_RATIO:
            errors.append(
                f"{rel_path}: {missing:,} missing_qid verdicts, up from {prev_missing:,} (Wikidata lookup failure?)"
            )
            status = "SUSPECT"
        print(f"  [{status}] {rel_path}: {count:,} anomalies" + (f" (was {prev_count:,})" if prev_count else ""))

    print("\n[Validator] Checking summary.json...")
    summary_path = os.path.join(DATA_DIR, "summary.json")
    if not os.path.exists(summary_path):
        errors.append("data/summary.json is missing")
    else:
        try:
            with open(summary_path, "r", encoding="utf-8") as f:
                summary = json.load(f)
            if "total_items" not in summary or "countries" not in summary:
                errors.append("data/summary.json missing total_items or countries dict")
        except Exception as e:
            errors.append(f"data/summary.json invalid: {e}")

    print("\n[Validator] Checking progress.json...")
    progress_errors = validate_progress(os.path.join(DATA_DIR, PROGRESS_FILE))
    errors.extend(progress_errors)
    print(f"  [{'FAIL' if progress_errors else 'OK'}] data/{PROGRESS_FILE}")

    print("\n[Validator] Checking matcher_metrics.json (held-out ML matcher quality)...")
    errors.extend(validate_matcher_metrics())

    return errors


def validate_matcher_metrics(rel_path: str = "data/matcher_metrics.json") -> List[str]:
    """Blocks a publish when the matcher's held-out precision is too low or regressed."""
    path = os.path.join(BASE_DIR, rel_path)
    if not os.path.exists(path):
        return [f"{rel_path} is missing (run python pipeline/evaluate_matcher.py)"]
    try:
        with open(path, "r", encoding="utf-8") as f:
            current = json.load(f)
    except (OSError, ValueError) as e:
        return [f"{rel_path} is not valid JSON: {e}"]
    errs = check_metrics(current, get_git_file_json(rel_path))
    m = current.get("model") or {}
    print(f"  [{'FAIL' if errs else 'OK'}] precision@{current.get('threshold')}: {m.get('precision')}, "
          f"picker precision@top1: {m.get('precision_at_top1')}")
    return [f"{rel_path}: {e}" for e in errs]


def main():
    errors = validate_all_datasets()
    if errors:
        print("\n[FAIL] Data validation failed! Blocking publish:")
        for e in errors:
            print(f"  - {e}")
        sys.exit(1)
    print("\n[OK] All datasets passed schema and shrink guard validation.")


if __name__ == "__main__":
    main()
