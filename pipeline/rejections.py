"""
Suggestions that several mappers marked as wrong (backend/app/routers/feedback.py).

One report is an opinion; from MIN_MAPPERS on, the pipeline stops publishing the suggestion for everyone.
"""

import os
from collections import Counter
from typing import Any, Callable, Dict, FrozenSet, Tuple

import requests

FEEDBACK_URL = os.environ.get("OSMWD_FEEDBACK_URL", "https://wikidata.saudiosm.org/api/v1/feedback")
MIN_MAPPERS = 2

# (osm_type + osm_id, qid, kind, fix)
Rejection = Tuple[str, str, str, str]


def describe_fix(fix: Dict[str, Any]) -> str:
    """The text the API stores for a finding's fix. Keep in step with _describe_fix() in feedback.py."""
    fix = fix or {}
    tags = (f"{k}={v}" for k, v in (fix.get("tags") or {}).items())
    return " ".join(str(v) for v in (fix.get("action"), fix.get("to_tag") or fix.get("property"), fix.get("value"), *tags) if v)


def fetch_rejections(get: Callable = requests.get) -> FrozenSet[Rejection]:
    """Never fails the update: without an answer every suggestion is published."""
    try:
        r = get(FEEDBACK_URL, timeout=20)
        r.raise_for_status()
        mappers: Counter = Counter()
        for row in r.json()["items"]:  # one row per reason; a mapper has one report per suggestion
            mappers[f"{row['osm_type']}{row['osm_id']}", row["qid"], row["kind"], row["fix"]] += int(row["mappers"])
    except (requests.RequestException, ValueError, KeyError, TypeError) as e:
        print(f"  [Feedback] Could not read the mappers' reports ({e}); no suggestion is held back.")
        return frozenset()
    rejected = frozenset(key for key, n in mappers.items() if n >= MIN_MAPPERS)
    print(f"  [Feedback] {len(mappers):,} reported suggestions, {len(rejected):,} rejected by {MIN_MAPPERS} or more mappers.")
    return rejected
