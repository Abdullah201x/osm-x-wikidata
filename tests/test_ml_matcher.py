"""
Unit Tests for pipeline.ml_matcher.

Covers:
- Fast planar coordinate distance approximation (lat_lon_distance_m)
- Category and ontology compatibility scoring
- Model loading from committed joblib artifact (ml_matcher_model.joblib)
- Pairwise feature extraction
- Candidate selection and probability ranking
"""

import os
import numpy as np
import pytest
from pipeline.ml_matcher import (
    lat_lon_distance_m,
    compute_category_compatibility,
    load_or_train_matcher,
    extract_pair_features,
    find_ml_candidate,
    MODEL_FILE,
)


def test_lat_lon_distance_planar():
    # Co-located point
    assert lat_lon_distance_m(24.7136, 46.6753, 24.7136, 46.6753) == 0.0

    # 1 km north (~0.00904 degrees)
    d = lat_lon_distance_m(24.7136, 46.6753, 24.72264, 46.6753)
    assert 990.0 < d < 1010.0

    # Symmetry
    d1 = lat_lon_distance_m(24.7, 46.6, 24.8, 46.8)
    d2 = lat_lon_distance_m(24.8, 46.8, 24.7, 46.6)
    assert abs(d1 - d2) < 1e-6


def test_category_compatibility():
    # Worship (cat 6 / Q32815) aligned with place_of_worship
    assert compute_category_compatibility(6, "Q32815", "amenity", "place_of_worship") == 1.0
    # Worship contradicted by restaurant
    assert compute_category_compatibility(6, "Q32815", "restaurant", "fast_food") == -1.0

    # Heritage aligned with historic
    assert compute_category_compatibility(2, "Q123", "historic", "monument") == 1.0
    # Heritage contradicted by highway
    assert compute_category_compatibility(2, "Q123", "highway", "primary") == -0.5

    # Geography aligned with peak/wadi
    assert compute_category_compatibility(3, "Q85", "natural", "peak") == 1.0
    # Geography contradicted by shop
    assert compute_category_compatibility(3, "Q85", "shop", "supermarket") == -0.8

    # Empty main_key is neutral
    assert compute_category_compatibility(1, "Q10", "", "") == 0.0


def test_station_compatibility():
    for p31 in ("Q55488", "Q11670533", "Q22808403", "Q22808404", "Q63979268"):
        assert compute_category_compatibility(5, p31, "railway", "station") == 1.0
        # The stop point and platform share the station's name but are not the station
        assert compute_category_compatibility(5, p31, "railway", "stop") == -1.0
        assert compute_category_compatibility(5, p31, "public_transport", "stop_position") == -1.0
    # A tram stop item may belong on a stop
    assert compute_category_compatibility(5, "Q2175765", "railway", "stop") == 0.0


def test_facility_named_after_a_place_is_not_the_place():
    assert compute_category_compatibility(5, "Q27686", "aeroway", "helipad") == -1.0
    assert compute_category_compatibility(6, "Q32815", "amenity", "parking") == -1.0
    assert compute_category_compatibility(5, "Q6501349", "amenity", "parking") == 1.0


def test_hotel_compatibility():
    assert compute_category_compatibility(5, "Q27686", "tourism", "hotel") == 1.0
    assert compute_category_compatibility(5, "Q27686", "building", "hotel") == 1.0
    assert compute_category_compatibility(5, "Q27686", "amenity", "cafe") == -1.0
    assert compute_category_compatibility(5, "Q27686", "shop", "mall") == -1.0
    # Other commercial items keep the broad rule
    assert compute_category_compatibility(5, "Q30022", "amenity", "cafe") == 1.0


def test_ml_model_loads_from_joblib():
    assert os.path.exists(MODEL_FILE), f"Committed ML model missing at {MODEL_FILE}"
    clf = load_or_train_matcher()
    assert clf is not None
    assert hasattr(clf, "predict_proba")


def test_extract_pair_features():
    wd_item = {
        "name_ar": "مسجد النور",
        "name_en": "Al Noor Mosque",
        "cat_id": 6,
        "p31_qid": "Q32815",
    }
    # osm_cand: (osm_type, osm_id, lat, lon, name, name_ar, name_en, main_key, main_val)
    osm_cand = ("node", 12345, 24.71, 46.67, "مسجد النور", "مسجد النور", "Al Noor Mosque", "amenity", "place_of_worship")
    features, direct_sim = extract_pair_features(wd_item, osm_cand, dist_m=45.0)

    assert isinstance(features, list)
    assert len(features) >= 5
    assert direct_sim >= 0.90
    assert all(isinstance(f, (int, float)) for f in features)


def test_find_ml_candidate():
    clf = load_or_train_matcher()
    wd_item = {
        "lat": 24.7136,
        "lon": 46.6753,
        "name_ar": "مسجد الملك عبد العزيز",
        "name_en": "King Abdulaziz Mosque",
        "cat_id": 6,
        "p31_qid": "Q32815",
    }
    candidates = [
        # Candidate 1: Close, matching name, place of worship
        ("node", 101, 24.7138, 46.6755, "مسجد الملك عبد العزيز", "مسجد الملك عبد العزيز", "King Abdulaziz Mosque", "amenity", "place_of_worship"),
        # Candidate 2: Far, pharmacy
        ("node", 202, 24.7250, 46.6900, "صيدلية النهدي", "صيدلية النهدي", "Nahdi Pharmacy", "amenity", "pharmacy"),
    ]

    result = find_ml_candidate(clf, wd_item, candidates, threshold=0.5)
    assert result is not None
    chosen_cand, prob, dist_m = result
    assert chosen_cand[1] == 101  # picked node 101
    assert prob >= 0.50
    assert 0 <= dist_m <= 400


@pytest.mark.parametrize("p31, wrong_tag, allowed_tag", [
    ("Q3914", ("amenity", "hospital"), ("amenity", "school")),
    ("Q3918", ("healthcare", "clinic"), ("amenity", "university")),
    ("Q16917", ("amenity", "school"), ("healthcare", "hospital")),
    ("Q16917", ("healthcare", "clinic"), ("building", "hospital")),
])
def test_explicit_facility_conflict_never_reaches_the_model(p31, wrong_tag, allowed_tag):
    class ConfidentModel:
        def predict_proba(self, rows):
            assert len(rows) == 1
            return np.array([[0.01, 0.99]])

    item = dict(lat=25, lon=46, cat=4, p31=p31, name_en="Al Noor")
    wrong = ("n", 1, 25, 46, "Al Noor", "", "Al Noor", *wrong_tag)
    allowed = ("w", 2, 25.0005, 46, "Al Noor", "", "Al Noor", *allowed_tag)
    assert find_ml_candidate(ConfidentModel(), item, [wrong]) is None
    assert find_ml_candidate(ConfidentModel(), item, [wrong, allowed])[0] == allowed
    assert find_ml_candidate(ConfidentModel(), dict(item, p31=""), [wrong])[0] == wrong

def test_match_evidence_and_tie_break():
    import numpy as np
    from pipeline.ml_matcher import match_evidence

    class Tied:
        def predict_proba(self, rows):
            return np.array([[0.2, 0.8]] * len(rows))

    item = dict(lat=25, lon=46, name_en="Noor Mosque", cat=6)
    base = ("n", 1, 25, 46, "Noor Mosque", "", "", "amenity")
    cafe = (*base, "cafe")
    mosque = (*base, "place_of_worship")
    assert match_evidence(item, cafe, 0)["type"] == -1
    assert match_evidence(item, mosque, 0)["en"] == 100
    assert find_ml_candidate(Tied(), item, [cafe, mosque])[0] == mosque


def test_locked_sklearn_is_the_version_that_trained_the_model():
    import re
    from pathlib import Path

    root = Path(__file__).resolve().parent.parent
    model = (root / "pipeline" / "ml_matcher_model.joblib").read_bytes()
    trained = {v.decode() for v in re.findall(rb"_sklearn_version\x94\x8c.(\d+\.\d+[\w.]*)\x94", model, re.DOTALL)}
    locked = re.search(r"^scikit-learn==(\S+)", (root / "requirements.txt").read_text(encoding="utf-8"), re.MULTILINE)
    assert trained == {locked.group(1)}, "retrain the matcher when changing scikit-learn"
