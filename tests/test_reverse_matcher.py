"""
Comprehensive Unit Tests for Reverse Matcher Engine.
Uses in-memory SQLite fixtures with explicit UTF-8 string encoding.
"""

import sqlite3
import pytest

import pipeline.reverse_matcher as rm
from pipeline.reverse_matcher import (
    ReverseAnalyzer,
    fetch_tagged_qids_batch,
    normalize_malformed_qid,
    init_tagged_qid_cache
)
from pipeline.arabic_normalizer import match_names_composite, strip_serial_suffix

@pytest.fixture
def in_memory_dbs():
    osm_conn = sqlite3.connect(":memory:")
    wd_conn = sqlite3.connect(":memory:")

    # OSM tables
    osm_cursor = osm_conn.cursor()
    osm_cursor.execute("""
    CREATE TABLE osm_linked (
        osm_type TEXT NOT NULL,
        osm_id INTEGER NOT NULL,
        lat REAL NOT NULL,
        lon REAL NOT NULL,
        qid TEXT NOT NULL,
        name TEXT,
        name_ar TEXT,
        name_en TEXT,
        main_key TEXT,
        main_val TEXT,
        tags_json TEXT,
        PRIMARY KEY (osm_type, osm_id)
    )
    """)
    osm_cursor.execute("""
    CREATE TABLE osm_relation_members (
        rel_id INTEGER NOT NULL,
        member_type TEXT NOT NULL,
        member_id INTEGER NOT NULL,
        role TEXT,
        PRIMARY KEY (rel_id, member_type, member_id, role)
    )
    """)
    osm_conn.commit()

    # Wikidata tables
    init_tagged_qid_cache(wd_conn)

    yield osm_conn, wd_conn
    osm_conn.close()
    wd_conn.close()

def test_normalize_malformed_qid():
    assert normalize_malformed_qid("Q851") == "Q851"
    assert normalize_malformed_qid("q851") == "Q851"
    assert normalize_malformed_qid("851") == "Q851"
    assert normalize_malformed_qid("https://www.wikidata.org/wiki/Q851") == "Q851"
    assert normalize_malformed_qid("wd:Q851") == "Q851"
    assert normalize_malformed_qid("invalid_string") is None

def test_arabic_serial_suffix_and_transliteration():
    # Disambiguation trailing number stripping
    assert strip_serial_suffix("جامع الرمال 1") == "جامع الرمال"
    assert strip_serial_suffix("مسجد السلام ٢") == "مسجد السلام"

    # Composite name matching
    sim1 = match_names_composite("جامع الرمال 1", "", "جامع الرمال", "")
    assert sim1 >= 0.95

    # Cross-script matching (Arabic vs Latin)
    sim2 = match_names_composite("مسجد الرمال", "", "", "Al Rimal Mosque")
    assert sim2 >= 0.70

def test_missing_backlink_high_confidence(in_memory_dbs):
    osm_conn, wd_conn = in_memory_dbs
    analyzer = ReverseAnalyzer(osm_conn, wd_conn)

    osm_obj = {
        "osm_type": "n",
        "osm_id": 1001,
        "lat": 24.7136,
        "lon": 46.6753,
        "qid": "Q99901",
        "name": "جامع الرمال",
        "name_ar": "جامع الرمال",
        "name_en": "Al Rimal Mosque",
        "main_key": "amenity",
        "main_val": "place_of_worship",
        "tags": {"amenity": "place_of_worship"}
    }
    wd_entity = {
        "qid": "Q99901",
        "status": "exists",
        "labels": {"ar": "جامع الرمال 1", "en": "Al Rimal Mosque"},
        "descriptions": {"ar": "مسجد في الرياض"},
        "p31": ["Q32815"],  # Mosque
        "p17": ["Q851"],
        "lat": 24.7137,
        "lon": 46.6754,
        "p11693": [],
        "p10689": [],
        "p402": []
    }

    findings = analyzer.audit_object(osm_obj, wd_entity, multi_info=None, existing_osm_ids={"n1001"})
    assert len(findings) == 1
    f = findings[0]
    assert f["kind"] == "missing_backlink"
    assert f["subkind"] == "high_confidence"
    assert f["confidence"] >= 0.85
    assert f["suggested_fix"]["property"] == "P11693"
    assert f["suggested_fix"]["value"] == "1001"

def test_broken_osm_tag_malformed(in_memory_dbs):
    osm_conn, wd_conn = in_memory_dbs
    analyzer = ReverseAnalyzer(osm_conn, wd_conn)

    osm_obj = {
        "osm_type": "n",
        "osm_id": 1002,
        "lat": 24.0,
        "lon": 45.0,
        "qid": "q851",
        "name": "Saudi Arabia",
        "name_ar": "",
        "name_en": "",
        "main_key": "",
        "main_val": "",
        "tags": {}
    }

    findings = analyzer.audit_object(osm_obj, None, None, {"n1002"})
    assert len(findings) == 1
    f = findings[0]
    assert f["kind"] == "broken_osm_tag"
    assert f["subkind"] == "malformed_qid"
    assert f["suggested_fix"]["value"] == "Q851"

def test_broken_osm_tag_redirect(in_memory_dbs):
    osm_conn, wd_conn = in_memory_dbs
    analyzer = ReverseAnalyzer(osm_conn, wd_conn)

    osm_obj = {
        "osm_type": "n",
        "osm_id": 1003,
        "lat": 24.0,
        "lon": 45.0,
        "qid": "Q100",
        "name": "Old Entity",
        "name_ar": "",
        "name_en": "",
        "main_key": "",
        "main_val": "",
        "tags": {}
    }
    wd_entity = {
        "qid": "Q100",
        "status": "redirect",
        "redirect_target": "Q200",
        "labels": {},
        "descriptions": {},
        "p31": []
    }

    findings = analyzer.audit_object(osm_obj, wd_entity, None, {"n1003"})
    assert len(findings) == 1
    f = findings[0]
    assert f["kind"] == "broken_osm_tag"
    assert f["subkind"] == "redirected_qid"
    assert f["suggested_fix"]["value"] == "Q200"

def test_wrong_key_migration_human(in_memory_dbs):
    osm_conn, wd_conn = in_memory_dbs
    analyzer = ReverseAnalyzer(osm_conn, wd_conn)

    osm_obj = {
        "osm_type": "w",
        "osm_id": 2001,
        "lat": 24.7,
        "lon": 46.7,
        "qid": "Q500",
        "name": "شارع الملك فهد",
        "name_ar": "شارع الملك فهد",
        "name_en": "King Fahd Road",
        "main_key": "highway",
        "main_val": "primary",
        "tags": {"highway": "primary"}
    }
    wd_entity = {
        "qid": "Q500",
        "status": "exists",
        "labels": {"ar": "فهد بن عبد العزيز", "en": "Fahd of Saudi Arabia"},
        "descriptions": {"ar": "ملك سابق"},
        "p31": ["Q5"],  # Human!
        "p17": ["Q851"]
    }

    findings = analyzer.audit_object(osm_obj, wd_entity, None, {"w2001"})
    assert len(findings) == 1
    f = findings[0]
    assert f["kind"] == "broken_osm_tag"
    assert f["subkind"] == "wrong_wikidata_key"
    assert f["suggested_fix"]["to_tag"] == "name:etymology:wikidata"
    assert f["suggested_fix"]["value"] == "Q500"

def test_wrong_key_migration_brand(in_memory_dbs):
    osm_conn, wd_conn = in_memory_dbs
    analyzer = ReverseAnalyzer(osm_conn, wd_conn)

    osm_obj = {
        "osm_type": "n",
        "osm_id": 1004,
        "lat": 24.7,
        "lon": 46.7,
        "qid": "Q4830453",
        "name": "ستاربكس",
        "name_ar": "ستاربكس",
        "name_en": "Starbucks",
        "main_key": "amenity",
        "main_val": "cafe",
        "tags": {"amenity": "cafe"}
    }
    wd_entity = {
        "qid": "Q4830453",
        "status": "exists",
        "labels": {"ar": "ستاربكس", "en": "Starbucks"},
        "descriptions": {"en": "coffee chain"},
        "p31": ["Q4830453"], # Company / enterprise
        "p17": ["Q30"]
    }

    findings = analyzer.audit_object(osm_obj, wd_entity, None, {"n1004"})
    assert len(findings) == 1
    f = findings[0]
    assert f["kind"] == "broken_osm_tag"
    assert f["subkind"] == "wrong_wikidata_key"
    assert f["suggested_fix"]["to_tag"] == "brand:wikidata"

def test_unmapped_legitimate_classes_no_false_conflict(in_memory_dbs):
    osm_conn, wd_conn = in_memory_dbs
    analyzer = ReverseAnalyzer(osm_conn, wd_conn)

    # Q928830 (metro station), Q11303 (skyscraper), Q66661665 (Saudi governorate)
    for qid, p31_class, name in [
        ("Q928830", "Q928830", "Olaya Metro Station"),
        ("Q11303", "Q11303", "Kingdom Centre"),
        ("Q66661665", "Q66661665", "Al-Diriyah Governorate")
    ]:
        osm_obj = {
            "osm_type": "n",
            "osm_id": 9999,
            "lat": 24.7,
            "lon": 46.7,
            "qid": qid,
            "name": name,
            "name_ar": name,
            "name_en": name,
            "main_key": "amenity",
            "main_val": "public",
            "tags": {}
        }
        wd_entity = {
            "qid": qid,
            "status": "exists",
            "labels": {"en": name},
            "descriptions": {},
            "p31": [p31_class],
            "lat": 24.7,
            "lon": 46.7,
            "p11693": [],
            "p10689": [],
            "p402": []
        }
        findings = analyzer.audit_object(osm_obj, wd_entity, None, {"n9999"})
        # Must NOT be classified as broken_osm_tag or conflict
        assert any(f["kind"] == "missing_backlink" for f in findings)
        assert not any(f.get("subkind") == "class_conflict" for f in findings)

def test_multi_tag_buckets(in_memory_dbs):
    osm_conn, wd_conn = in_memory_dbs
    analyzer = ReverseAnalyzer(osm_conn, wd_conn)

    # Bucket 1: Split linear ways (Wadi Hanifah / highway)
    linear_objects = [
        {"osm_type": "w", "osm_id": 1, "lat": 24.6, "lon": 46.5, "qid": "Q3595382", "main_key": "waterway", "main_val": "river", "tags": {}},
        {"osm_type": "w", "osm_id": 2, "lat": 24.7, "lon": 46.6, "qid": "Q3595382", "main_key": "waterway", "main_val": "river", "tags": {}},
    ]
    multi = analyzer.preclassify_multi_tagged(linear_objects)
    assert multi["Q3595382"]["bucket"] == "split_linear_ways"

    # Bucket 2: Duplicate POI representation (node + way within 150m)
    dup_objects = [
        {"osm_type": "n", "osm_id": 10, "lat": 24.7136, "lon": 46.6753, "qid": "Q123", "main_key": "amenity", "main_val": "hospital", "tags": {}},
        {"osm_type": "w", "osm_id": 20, "lat": 24.7138, "lon": 46.6755, "qid": "Q123", "main_key": "amenity", "main_val": "hospital", "tags": {}},
    ]
    multi_dup = analyzer.preclassify_multi_tagged(dup_objects)
    assert multi_dup["Q123"]["bucket"] == "duplicate_poi_representation"

    # Bucket 3: Parent admin pollution (two distant objects > 500m apart)
    pollution_objects = [
        {"osm_type": "n", "osm_id": 101, "lat": 17.5, "lon": 42.5, "qid": "Q65040815", "main_key": "place", "main_val": "village", "tags": {}},
        {"osm_type": "n", "osm_id": 102, "lat": 18.2, "lon": 43.1, "qid": "Q65040815", "main_key": "natural", "main_val": "peak", "tags": {}},
    ]
    multi_poll = analyzer.preclassify_multi_tagged(pollution_objects)
    assert multi_poll["Q65040815"]["bucket"] == "parent_admin_pollution"

def test_stale_node_to_way_upgrade(in_memory_dbs):
    osm_conn, wd_conn = in_memory_dbs
    analyzer = ReverseAnalyzer(osm_conn, wd_conn)

    # Way 5001 is mapped in OSM
    osm_obj = {
        "osm_type": "w",
        "osm_id": 5001,
        "lat": 24.7,
        "lon": 46.7,
        "qid": "Q777",
        "name": "Building",
        "name_ar": "",
        "name_en": "",
        "main_key": "building",
        "main_val": "yes",
        "tags": {}
    }
    # Wikidata P10689 points to way 4000 (which is absent in OSM)
    wd_entity = {
        "qid": "Q777",
        "status": "exists",
        "labels": {},
        "descriptions": {},
        "p31": ["Q41176"],
        "p10689": ["4000"]
    }

    findings = analyzer.audit_object(osm_obj, wd_entity, None, existing_osm_ids={"w5001"})
    assert len(findings) == 1
    f = findings[0]
    assert f["kind"] == "conflict"
    assert f["subkind"] == "stale_node_to_way_upgrade"
    # The cache cannot prove that way 4000 was deleted, so no claim replacement is proposed
    assert f["suggested_fix"]["action"] == "review"


# --- Wikidata lookups ---

class _Response:
    headers = {}

    def __init__(self, status_code, payload=None):
        self.status_code = status_code
        self._payload = payload

    def json(self):
        return self._payload


@pytest.fixture
def api(monkeypatch):
    """Stubs wbgetentities: set api.reply to a function from the requested ids to a _Response."""
    class Api:
        reply = None
        requests = []

    state = Api()
    state.requests = []

    def get(self, url, timeout=None):
        ids = url.split("&ids=")[1].split("&")[0].split("|")
        state.requests.append(ids)
        return state.reply(ids)

    monkeypatch.setattr(rm.requests.Session, "get", get)
    monkeypatch.setattr(rm.time, "sleep", lambda s: None)
    return state


def _entities(ids):
    return _Response(200, {"entities": {q: {"id": q, "lastrevid": 1} for q in ids}})


def _statuses(conn):
    return dict(conn.execute(f"SELECT qid, status FROM {rm.TAGGED_CACHE_TABLE}"))


@pytest.mark.parametrize("failure", [
    _Response(503),
    _Response(500),
    _Response(200, {"error": {"code": "maxlag"}}),
    _Response(200, {}),
])
def test_failed_lookup_gives_no_verdict_and_is_not_cached(in_memory_dbs, api, failure):
    osm_conn, wd_conn = in_memory_dbs
    api.reply = lambda ids: failure
    result = fetch_tagged_qids_batch(["Q851"], wd_conn)
    assert result == {}
    assert _statuses(wd_conn) == {}
    assert len(api.requests) == 4
    assert ReverseAnalyzer(osm_conn, wd_conn).audit_object(_obj("n", 1), None, None, set()) == []


def test_failed_lookup_falls_back_to_the_expired_row(in_memory_dbs, api):
    _, wd_conn = in_memory_dbs
    api.reply = _entities
    fetch_tagged_qids_batch(["Q851"], wd_conn)
    api.reply = lambda ids: _Response(503)
    result = fetch_tagged_qids_batch(["Q851"], wd_conn, force_refresh=True)
    assert result["Q851"]["status"] == "exists"


def test_one_nonexistent_qid_does_not_fail_its_batch(in_memory_dbs, api):
    _, wd_conn = in_memory_dbs

    def reply(ids):
        for bad in ("Q99999999999", "Q99999999998"):
            if bad in ids:
                return _Response(200, {"error": {"code": "no-such-entity", "id": bad}})
        return _entities(ids)

    api.reply = reply
    result = fetch_tagged_qids_batch(["Q1", "Q99999999999", "Q2", "Q99999999998"], wd_conn)
    assert {q: e["status"] for q, e in result.items()} == {
        "Q1": "exists", "Q2": "exists", "Q99999999999": "missing", "Q99999999998": "missing"
    }
    assert len(api.requests) == 3


def test_redirect_is_read_from_the_entity(in_memory_dbs, api):
    _, wd_conn = in_memory_dbs
    api.reply = lambda ids: _Response(200, {"entities": {
        "Q59431323": {"id": "Q42", "redirects": {"from": "Q59431323", "to": "Q42"}}
    }})
    ent = fetch_tagged_qids_batch(["Q59431323"], wd_conn)["Q59431323"]
    assert (ent["status"], ent["redirect_target"]) == ("redirect", "Q42")


def test_rows_cached_by_the_old_parser_are_discarded():
    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE TABLE tagged_qid_cache (qid TEXT, status TEXT, fetched_at INTEGER)")
    conn.execute("CREATE INDEX idx_tagged_fetched ON tagged_qid_cache(fetched_at)")
    init_tagged_qid_cache(conn)
    assert _statuses(conn) == {}
    assert conn.execute("SELECT 1 FROM sqlite_master WHERE name = 'tagged_qid_cache'").fetchone() is None
    conn.execute(f"INSERT INTO {rm.TAGGED_CACHE_TABLE} (qid, status) VALUES ('Q1', 'exists')")
    init_tagged_qid_cache(conn)
    assert _statuses(conn) == {"Q1": "exists"}, "only the old table is dropped"


# --- Verdicts ---

def _obj(otype, oid, key="building", val="yes", lat=24.7, lon=46.7, qid="Q9", name="", **tags):
    return {
        "osm_type": otype, "osm_id": oid, "lat": lat, "lon": lon, "qid": qid, "name": name, "name_ar": "",
        "name_en": "", "main_key": key, "main_val": val, "tags": {key: val, **tags}
    }


def _wd(p31, **extra):
    return {"qid": "Q9", "status": "exists", "labels": {}, "descriptions": {}, "p31": p31, **extra}


def _audit_group(dbs, objects, entity):
    analyzer = ReverseAnalyzer(*dbs)
    info = analyzer.preclassify_multi_tagged(objects)["Q9"]
    ids = {f"{o['osm_type']}{o['osm_id']}" for o in objects}
    return {f"{o['osm_type']}{o['osm_id']}": analyzer.audit_object(o, entity, info, ids) for o in objects}


def _fix(dbs, obj, p31):
    found = ReverseAnalyzer(*dbs).audit_object(obj, _wd(p31), None, set())
    return found[0]["suggested_fix"] if found else None


@pytest.mark.parametrize("key, val, to_tag", [
    ("shop", "supermarket", "brand:wikidata"),
    ("amenity", "bank", "brand:wikidata"),
    ("tourism", "hotel", "brand:wikidata"),
    ("landuse", "industrial", "operator:wikidata"),
    ("man_made", "water_works", "operator:wikidata"),
    ("amenity", "parking", "operator:wikidata"),
    ("place", "suburb", None),
    ("office", "company", None),
    ("building", "yes", None),
    ("landuse", "farmland", None),
])
def test_company_item_moves_to_the_key_that_fits_the_place(in_memory_dbs, key, val, to_tag):
    fix = _fix(in_memory_dbs, _obj("w", 1, key, val), ["Q4830453"])
    assert fix.get("to_tag") == to_tag
    assert fix["target"] == ("osm" if to_tag else "review")


@pytest.mark.parametrize("key, val, to_tag", [
    ("historic", "tomb", "buried:wikidata"),
    ("cemetery", "grave", "buried:wikidata"),
    ("historic", "memorial", "subject:wikidata"),
    ("tourism", "artwork", "subject:wikidata"),
    ("amenity", "school", "name:etymology:wikidata"),
])
def test_person_item_moves_to_the_key_that_fits_the_place(in_memory_dbs, key, val, to_tag):
    assert _fix(in_memory_dbs, _obj("n", 1, key, val), ["Q5"])["to_tag"] == to_tag


def test_event_links_are_never_offered_for_removal(in_memory_dbs):
    battle, disambiguation = "Q178561", "Q4167410"
    assert _fix(in_memory_dbs, _obj("n", 1, "historic", "battlefield"), [battle]) is None
    assert _fix(in_memory_dbs, _obj("n", 1, "historic", "memorial"), [battle])["target"] == "review"
    assert _fix(in_memory_dbs, _obj("n", 1, "historic", "battlefield"), [disambiguation])["action"] == "remove_tag"


def test_adjacent_objects_sharing_a_qid_are_only_sent_to_review(in_memory_dbs):
    found = _audit_group(
        in_memory_dbs, [_obj("w", 1), _obj("w", 2, "leisure", "park", lat=24.7001)], _wd(["Q16917"])
    )
    for f in (found["w1"][0], found["w2"][0]):
        assert f["subkind"] == "shared_qid"
        assert f["suggested_fix"]["action"] == "review"
        assert f["suggested_fix"]["target"] == "review", "the UI offers its repair button for target 'osm'"


@pytest.mark.parametrize("p402", [["1"], []])
def test_governorate_relation_keeps_its_qid_and_distant_villages_do_not(in_memory_dbs, p402):
    found = _audit_group(in_memory_dbs, [
        _obj("r", 1, "boundary", "administrative", name="محافظة"),
        _obj("n", 2, "place", "village", lat=24.9, name="قرية"),
        _obj("n", 3, "place", "town", lat=24.9, name="محافظة"),
        _obj("n", 4, "place", "village", lat=0.0, lon=0.0, name="بلا موقع"),
    ], _wd(["Q66661665"], p402=p402))
    assert not any(f["kind"] == "conflict" for f in found["r1"])
    assert found["n2"][0]["suggested_fix"]["action"] == "review", "OSM has no tag for a parent region's item"
    assert found["n3"][0]["suggested_fix"]["action"] == "review", "the place node of the same name"
    assert found["n4"][0]["suggested_fix"]["action"] == "review", "no distance can be drawn from (0, 0)"


def test_distant_objects_without_a_known_owner_go_to_review(in_memory_dbs):
    found = _audit_group(in_memory_dbs, [_obj("n", 1), _obj("n", 2, lat=25.5)], _wd(["Q66661665"]))
    assert found["n1"][0]["subkind"] == "parent_admin_pollution"
    assert found["n1"][0]["suggested_fix"]["action"] == "review"


def test_object_wikidata_already_links_to_is_not_in_conflict(in_memory_dbs):
    found = _audit_group(in_memory_dbs, [_obj("w", 1), _obj("n", 2, lat=25.5)], _wd(["Q16917"], p10689=["1"]))
    assert not any(f["kind"] == "conflict" for f in found["w1"])


def test_route_relation_with_unlisted_ways_is_benign(in_memory_dbs):
    found = _audit_group(in_memory_dbs, [
        _obj("r", 1, "", "", type="route"),
        _obj("w", 2, "highway", "primary"),
        _obj("w", 3, "highway", "primary", lat=25.5),
    ], _wd(["Q34442"]))
    assert found["w2"] == found["w3"] == []
    assert not any(f["kind"] == "conflict" for f in found["r1"])


@pytest.mark.parametrize("p31", [["Q11707"], ["Q16917", "Q4830453"]])
def test_restaurant_and_business_running_a_place_keep_their_qid(in_memory_dbs, p31):
    findings = ReverseAnalyzer(*in_memory_dbs).audit_object(_obj("n", 1), _wd(p31), None, {"n1"})
    assert not any(f["kind"] == "broken_osm_tag" for f in findings)


def test_element_wikidata_points_to_is_found_without_a_wikidata_tag(in_memory_dbs):
    osm_conn, wd_conn = in_memory_dbs
    osm_conn.execute("CREATE TABLE osm_candidates (osm_type TEXT, osm_id INTEGER)")
    osm_conn.execute("INSERT INTO osm_candidates VALUES ('n', 55)")
    analyzer = ReverseAnalyzer(osm_conn, wd_conn)
    ent = _wd(["Q16917"], p11693=["55", "56"], p10689=[], p402=[])
    ids = analyzer.existing_osm_ids([_obj("n", 1)], {"Q9": ent})
    assert ids == {"n1", "n55"}
    assert analyzer.audit_object(_obj("n", 1), ent, None, ids)[0]["subkind"] == "active_id_conflict"


@pytest.mark.parametrize("raw", ["Q1;Q2", "q0", "q0851", "Q0"])
def test_ambiguous_or_invalid_qids_are_not_normalized(raw):
    assert normalize_malformed_qid(raw) is None


@pytest.mark.parametrize("raw, entity, action, value", [
    ("Q1;Q2", None, "review", "Q1;Q2"),
    ("q0851", None, "review", "q0851"),
    ("yes", None, "remove_tag", ""),
    ("q999", {"status": "missing"}, "remove_tag", ""),
    ("q100", {"status": "redirect", "redirect_target": "Q200"}, "replace_tag", "Q200"),
])
def test_malformed_tag_repairs_lose_nothing(in_memory_dbs, raw, entity, action, value):
    f = ReverseAnalyzer(*in_memory_dbs).audit_object(_obj("n", 1, qid=raw), entity, None, {"n1"})[0]
    assert f["subkind"] == "malformed_qid"
    assert (f["suggested_fix"]["action"], f["suggested_fix"]["value"]) == (action, value)


def test_relation_without_coordinates_gets_its_country_from_wikidata(in_memory_dbs):
    osm_conn, wd_conn = in_memory_dbs
    osm_conn.executemany("INSERT INTO osm_linked VALUES ('r',?,0.0,0.0,?,'','','','','','{}')", [(1, "Q9"), (2, "Q8")])
    wd_conn.execute("CREATE TABLE wikidata_cache (qid TEXT, lat REAL, lon REAL)")
    wd_conn.execute("INSERT INTO wikidata_cache VALUES ('Q9', 24.7, 46.7)")
    analyzer = ReverseAnalyzer(osm_conn, wd_conn)
    analyzer.country_matcher.match_point = lambda lat, lon: "SA" if (lat, lon) == (24.7, 46.7) else None
    try:
        objects = analyzer.load_country_linked_objects("SA")
    finally:
        del analyzer.country_matcher.match_point
    assert [o["osm_id"] for o in objects] == [1]

    findings = analyzer.audit_object(objects[0], _wd(["Q34442"], lat=24.7, lon=46.7), None, {"r1"})
    backlink = next(f for f in findings if f["kind"] == "missing_backlink")
    assert backlink["wikidata"]["dist_m"] is None
    assert not any("Proximity" in r or "proximity" in r for r in backlink["reasons"])


@pytest.fixture
def bahrain_run(tmp_path, monkeypatch):
    """run_reverse_analysis() for Bahrain: one linked village without name:en, one village without an item."""
    from pipeline.wikidata_fetcher import NO_COORDS_TABLE
    osm = sqlite3.connect(tmp_path / "osm.db")
    osm.execute("""CREATE TABLE osm_linked (osm_type, osm_id, lat, lon, qid, name, name_ar, name_en, main_key, main_val, tags_json)""")
    osm.execute("CREATE TABLE osm_relation_members (rel_id, member_type, member_id, role)")
    osm.execute("CREATE TABLE osm_candidates (osm_type, osm_id, lat, lon, name, name_ar, name_en, main_key, main_val, tags_json)")
    osm.execute("INSERT INTO osm_linked VALUES (?,?,?,?,?,?,?,?,?,?,?)", (
        "n", 1, 26.05, 50.49, "Q1", "الزلاق", "", "", "place", "village", '{"name": "الزلاق", "place": "village"}'))
    osm.execute("INSERT INTO osm_candidates VALUES ('n', 2, 26.0, 50.55, 'الدور', '', 'Ad Dur', 'place', 'village', '')")
    osm.execute("INSERT INTO osm_candidates VALUES ('w', 3, 26.0501, 50.4901, 'الزلاق', '', '', 'place', 'village', '')")
    osm.executemany("INSERT INTO osm_candidates VALUES ('n', ?, ?, ?, 'Starbucks', '', '', 'amenity', 'cafe', ?)", [
        (4, 26.1, 50.5, '{"amenity": "cafe", "name": "Starbucks"}'),
        (5, 25.3, 51.5, '{"amenity": "cafe", "name": "Starbucks"}')])  # in Qatar
    osm.commit()
    osm.close()
    wd = sqlite3.connect(tmp_path / "wd.db")
    wd.execute("CREATE TABLE wikidata_cache (qid, lat, lon, name_ar, name_en, wikipedia_ar, wikipedia_en)")
    wd.execute("INSERT INTO wikidata_cache VALUES ('Q1', 26.05, 50.49, 'الزلاق', 'Zallaq', '', '')")
    wd.execute(f"CREATE TABLE {NO_COORDS_TABLE} (country_code, items)")
    wd.commit()
    wd.close()
    monkeypatch.setattr(rm, "OSM_CACHE_DB", str(tmp_path / "osm.db"))
    monkeypatch.setattr(rm, "WIKIDATA_CACHE_DB", str(tmp_path / "wd.db"))
    monkeypatch.setattr(rm, "DATA_DIR", str(tmp_path))
    monkeypatch.setattr(rm, "drop_known_names", lambda findings, qid: findings)
    monkeypatch.setattr(rm, "fetch_tagged_qids_batch", lambda qids, conn, **k: {"Q1": {
        "qid": "Q1", "status": "active", "name_ar": "الزلاق", "name_en": "Zallaq", "p31": ["Q532"],
        "p11693": ["1"], "p10689": [], "p402": [], "lat": 26.05, "lon": 50.49}})

    def run(**kwargs):
        result = rm.run_reverse_analysis("bh", **kwargs)
        extra = [(f["kind"], f["osm_id"]) for f in result["items"] if f["kind"] in ("missing_tags", "no_item")]
        assert all(result["counts"][k] == sum(f["kind"] == k for f in result["items"]) for k in ("brand_tags", "place_issue"))
        run.items = result["items"]
        assert (result["counts"]["missing_tags"], result["counts"]["no_item"]) == tuple(
            sum(k == kind for k, _ in extra) for kind in ("missing_tags", "no_item"))
        return extra
    return run


def test_missing_names_and_places_without_item_are_published(bahrain_run):
    assert bahrain_run() == [("missing_tags", 1), ("no_item", 2)]


def test_rejected_and_already_suggested_places_are_left_out(bahrain_run):
    assert bahrain_run(
        rejections=frozenset({("n1", "Q1", "missing_tags", "check_names name:ar=الزلاق name:en=Zallaq")}),
        suggested_refs={"n2"}) == []


def test_brands_and_places_mapped_twice_are_published(bahrain_run):
    bahrain_run()
    found = {f["osm_id"]: f for f in bahrain_run.items if f["kind"] in ("brand_tags", "place_issue")}
    assert set(found) == {3, 4}
    assert found[3]["suggested_fix"] == {"target": "review", "action": "merge_places", "value": "n1"}
    assert found[4]["qid"] == "Q37158"


def test_brand_item_of_an_unknown_class_moves_to_brand_wikidata(in_memory_dbs):
    # Little Caesars is a "pizza chain" on Wikidata, which BRAND_OPERATOR_CLASSES does not list
    obj = {**_obj("n", 1, qid="Q1393809"), "tags": {"amenity": "fast_food", "name": "Little Caesars"}}
    [finding] = ReverseAnalyzer(*in_memory_dbs).audit_object(obj, _wd(["Q18654742"]), None, {"n1"})
    assert finding["subkind"] == "wrong_wikidata_key"
    assert finding["suggested_fix"]["to_tag"] == "brand:wikidata"


@pytest.mark.parametrize("bucket_objects", [
    [_obj("w", 1, "waterway", "river"), _obj("w", 2, "waterway", "river", lat=24.8)],
    [_obj("r", 5, "", "", type="route"), _obj("w", 1, "highway", "primary"), _obj("w", 2, "highway", "primary", lat=24.8)],
])
def test_segments_are_no_conflict_when_wikidata_names_another_segment(in_memory_dbs, bucket_objects):
    found = _audit_group(in_memory_dbs, bucket_objects, _wd(["Q4022"], p10689=["1"]))
    assert found["w1"] == found["w2"] == []


def test_latin_name_without_name_en_is_compared_with_the_english_label(in_memory_dbs):
    entity = _wd(["Q16917"], labels={"ar": "برج المملكة", "en": "Kingdom Tower"})
    findings = ReverseAnalyzer(*in_memory_dbs).audit_object(_obj("n", 1, name="Kingdom Tower"), entity, None, {"n1"})
    [link] = [f for f in findings if f["kind"] == "missing_backlink"]
    assert any(r.startswith("Exact name match") for r in link["reasons"])


@pytest.mark.parametrize("name, gap", [("Kingdom Tower", False), ("برج المملكة", True)])
def test_only_an_arabic_osm_name_shows_a_missing_arabic_label(in_memory_dbs, name, gap):
    entity = _wd(["Q16917"], labels={"en": "Kingdom Tower"}, lat=24.7, lon=46.7)
    findings = ReverseAnalyzer(*in_memory_dbs).audit_object(_obj("n", 1, name=name), entity, None, {"n1"})
    assert any(f["subkind"] == "missing_ar_label" for f in findings) == gap
