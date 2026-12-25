"""Run the synthetic challenge with python -m tests.evaluate_matcher_challenge."""

import json
from pathlib import Path

import joblib

from pipeline.ml_matcher import MODEL_FILE, M_PER_DEG_LAT, find_ml_candidate


def main():
    cases_path = Path(__file__).with_name("fixtures") / "matcher_challenge.json"
    cases = json.loads(cases_path.read_text(encoding="utf-8"))
    model = joblib.load(MODEL_FILE)
    correct = 0
    for case in cases:
        wd = dict(case["wikidata"], lat=24.7, lon=46.7)
        candidates = [
            (
                "w", index, wd["lat"] + row["distance_m"] / M_PER_DEG_LAT,
                wd["lon"], row["name_en"], row.get("name_ar", ""),
                row["name_en"], *row["tag"],
            )
            for index, row in enumerate(case["osm"])
        ]
        result = find_ml_candidate(model, wd, candidates)
        expected = next((i for i, row in enumerate(case["osm"]) if row["same_place"]), None)
        actual = result[0][1] if result else None
        correct += actual == expected
        selection = f"{result[0][4]} ({result[1]:.2%})" if result else "abstain"
        print(f"{case['id']}: {'OK' if actual == expected else 'MISS'} — {selection}")
    print(f"{correct}/{len(cases)} correct")


if __name__ == "__main__":
    main()
