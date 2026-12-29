"""
Unit Tests for pipeline.matcher.

Tests the Forward Conflation engine:
- Direct linked status (status = 2)
- ML Candidate match status (status = 1)
- Clean missing status (status = 0)
- Filtering of non-physical entities
- 15-element tuple layout contract [0..14]
"""

import sqlite3
import pytest
from pipeline.matcher import match_country_items


@pytest.fixture
def test_osm_db(tmp_path, monkeypatch):
    """Creates a temporary OSM cache SQLite database with synthetic candidate & linked data."""
    db_path = tmp_path / "test_osm_cache.db"
    conn = sqlite3.connect(db_path)
    cur = conn.cursor()

    cur.execute("""
    CREATE TABLE osm_linked (
        osm_type TEXT,
        osm_id INTEGER,
        qid TEXT PRIMARY KEY,
        lat REAL DEFAULT 26.3,
        lon REAL DEFAULT 50.4,
        name TEXT,
        name_ar TEXT,
        name_en TEXT,
        main_key TEXT,
        main_val TEXT
    )
    """)
    cur.execute("""
    CREATE TABLE osm_candidates (
        osm_type TEXT,
        osm_id INTEGER,
        lat REAL,
        lon REAL,
        name TEXT,
        name_ar TEXT,
        name_en TEXT,
        main_key TEXT,
        main_val TEXT,
        wikipedia TEXT DEFAULT '',
        website TEXT DEFAULT ''
    )
    """)

    # Linked item: Q100 linked to node 1000
    cur.execute("INSERT INTO osm_linked (osm_type, osm_id, qid) VALUES ('node', 1000, 'Q100')")

    # Unlinked candidate: node 2000 near (26.2, 50.5)
    cur.execute("""
    INSERT INTO osm_candidates VALUES
    ('node', 2000, 26.2001, 50.5001, 'مسجد النور', 'مسجد النور', 'Al Noor Mosque', 'amenity', 'place_of_worship', '', '')
    """)

    conn.commit()
    conn.close()

    monkeypatch.setattr("pipeline.matcher.OSM_CACHE_DB", str(db_path))
    return db_path


def test_matcher_direct_linked(test_osm_db):
    wd_items = [
        {
            "qid": "Q100",
            "lat": 26.2,
            "lon": 50.5,
            "cat": 6,
            "p31": "Q32815",
            "name_ar": "مسجد الفتح",
            "name_en": "Al Fath Mosque",
        }
    ]

    result = match_country_items("BH", wd_items)
    assert result["country"] == "BH"
    assert result["counts"]["linked"] == 1
    assert len(result["items"]) == 1

    item = result["items"][0]
    assert item[0] == 100     # qid_num
    assert item[4] == 2       # status 2: LINKED
    assert item[8] == "node1000"


def test_matcher_candidate_match(test_osm_db):
    wd_items = [
        {
            "qid": "Q200",
            "lat": 26.2000,
            "lon": 50.5000,
            "cat": 6,
            "p31": "Q32815",
            "name_ar": "مسجد النور",
            "name_en": "Al Noor Mosque",
        }
    ]

    result = match_country_items("BH", wd_items)
    assert result["counts"]["candidates"] == 1
    item = result["items"][0]
    assert item[0] == 200
    assert item[4] == 1       # status 1: CANDIDATE_MATCH
    assert item[8] == "node2000"
    assert "Match" in item[9]


def test_matcher_missing_in_osm(test_osm_db):
    # Remote point with no nearby candidate
    wd_items = [
        {
            "qid": "Q300",
            "lat": 26.0000,
            "lon": 50.0000,
            "cat": 6,
            "p31": "Q32815",
            "name_ar": "مسجد بعيد",
            "name_en": "Remote Mosque",
        }
    ]

    result = match_country_items("BH", wd_items)
    assert result["counts"]["missing"] == 1
    item = result["items"][0]
    assert item[0] == 300
    assert item[4] == 0       # status 0: MISSING_IN_OSM
    assert item[8] == ""


def test_matcher_filters_non_physical(test_osm_db):
    wd_items = [
        {
            "qid": "Q400",
            "lat": 26.2,
            "lon": 50.5,
            "cat": 1,
            "p31": "Q5",  # Human
            "name_ar": "شخصية تاريخية",
            "name_en": "Historical Person",
        }
    ]

    result = match_country_items("BH", wd_items)
    assert result["counts"]["filtered_non_physical"] == 1
    assert len(result["items"]) == 0


def test_matcher_15_tuple_layout(test_osm_db):
    wd_items = [
        {
            "qid": "Q555",
            "lat": 26.22,
            "lon": 50.58,
            "cat": 2,
            "p31": "Q1234",
            "name_ar": "متحف البحرين",
            "name_en": "Bahrain Museum",
            "image": "http://commons/img.jpg",
            "wikipedia_ar": "متحف_البحرين",
            "wikipedia_en": "https://en.wikipedia.org/wiki/Bahrain_National_Museum_%28Manama%29",
            "website": "https://museum.bh",
            "dissolved": "",
            "twitter": "museum_bh"
        }
    ]

    result = match_country_items("BH", wd_items)
    assert len(result["items"]) == 1
    t = result["items"][0]

    # Verify exact 15-element layout
    assert len(t) == 15
    assert t[0] == 555                     # [0] qid_num
    assert t[1] == 26.22                   # [1] lat
    assert t[2] == 50.58                   # [2] lon
    assert t[3] == 2                       # [3] cat_id
    assert t[4] in (0, 1, 2)               # [4] status
    assert t[5] == "متحف البحرين"          # [5] name_ar
    assert t[6] == "Bahrain Museum"        # [6] name_en
    assert t[7] == "Q1234"                 # [7] p31
    assert isinstance(t[8], str)           # [8] osm_ref
    assert isinstance(t[9], str)           # [9] cand_info
    assert t[10] == "http://commons/img.jpg" # [10] image
    assert t[11] == "متحف_البحرين"         # [11] wiki_ar
    assert t[12] == "https://museum.bh"    # [12] website
    assert t[13] == ""                     # [13] dissolved
    assert t[14] == "museum_bh||"          # [14] social_pipe

    # The English article title is stored beside the rows, not in them
    assert result["wikipedia_en"] == {"Q555": "Bahrain National Museum (Manama)"}


def test_matcher_reads_every_qid_of_a_multi_value_tag(test_osm_db):
    conn = sqlite3.connect(test_osm_db)
    conn.executemany("INSERT INTO osm_linked (osm_type, osm_id, qid) VALUES (?, ?, ?)", [
        ("way", 3000, "Q600; Q700"),
        ("way", 3001, "Q100;Q800"),
    ])
    conn.commit()
    conn.close()

    base = {"lat": 26.0, "lon": 50.4, "cat": 6, "p31": "Q32815", "name_ar": "مسجد", "name_en": ""}
    result = match_country_items("BH", [{"qid": q, **base} for q in ("Q100", "Q600", "Q700")])
    # Q100 keeps the element that carries it alone
    assert [(i[4], i[8]) for i in result["items"]] == [(2, "node1000"), (2, "way3000"), (2, "way3000")]


def _item(qid, lat=None, lon=None, p31="Q532", **extra):
    return {"qid": qid, "lat": lat, "lon": lon, "cat": 1, "p31": p31, "name_ar": "", "name_en": "",
            "wikipedia_en": "", "near_lat": 26.1, "near_lon": 50.5, "near_en": "Southern Governorate", **extra}


@pytest.fixture
def places(test_osm_db, monkeypatch):
    conn = sqlite3.connect(test_osm_db)
    conn.executemany("INSERT INTO osm_candidates VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [
        ("n", 1, 26.0, 50.5, "الزلاق", "", "Zallaq", "place", "village", "ar:الزلاق", ""),
        ("n", 2, 26.1, 50.5, "الدور", "", "Ad Dur", "place", "village", "", ""),
        ("w", 3, 26.2, 50.6, "متحف", "", "Museum", "tourism", "museum", "", ""),
    ])
    conn.commit()
    conn.close()
    monkeypatch.setattr("pipeline.matcher.resolve_articles", lambda articles: {("ar", "الزلاق"): "Q1"})


def test_items_without_coordinates_are_published_only_with_an_element(places):
    result = match_country_items("BH", [], [
        _item("Q1", name_en="Zallaq"), _item("Q2", name_ar="الدور"), _item("Q3", p31="Q33506", name_en="Museum", osm_id="w3"),
        _item("Q4", name_ar="قرية أخرى"), _item("Q100", name_en="Linked"),
    ])
    assert [(i[0], i[1], i[4], i[8]) for i in result["items"]] == [
        (1, 26.0, 1, "n1"), (2, 26.1, 1, "n2"), (3, 26.2, 1, "w3"), (100, 26.3, 2, "node1000")]
    assert {q: e["via"] for q, e in result["match_evidence"].items()} == {"Q1": "wikipedia", "Q2": "region", "Q3": "osm_id"}
    assert result["match_evidence"]["Q2"] == {"via": "region", "no_coords": True, "near_en": "Southern Governorate"}
    assert result["counts"]["candidates"] == 3 and result["counts"]["missing"] == 0


def test_an_article_beats_distance_but_not_a_link_that_is_too_far_away(places):
    near, far = (match_country_items("BH", [_item("Q1", lat, 50.5, name_en="Zallaq")])["items"][0] for lat in (26.05, 26.3))
    assert near[4] == 1 and near[8] == "n1" and "% Match" not in near[9]
    assert far[4] == 0


@pytest.mark.parametrize("rejected, status", [
    (("n1", "Q1", "candidate", "link"), None), (("n1", "Q9", "candidate", "link"), 1)])
def test_a_rejected_candidate_is_not_suggested_again(places, rejected, status):
    items = match_country_items("BH", [], [_item("Q1", name_en="Z")], frozenset({rejected}))["items"]
    assert [i[4] for i in items] == ([] if status is None else [status])
