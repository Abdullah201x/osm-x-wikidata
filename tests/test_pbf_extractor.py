"""
Tests for pipeline/pbf_extractor.py
Verifies OSM PBF tag filtering, database schema initialization,
spatial bounding box sanity checks, and entity extraction logic.
"""

import os
import pathlib
import re
import sqlite3
import pytest

from pipeline import pbf_extractor
from pipeline.pbf_extractor import (
    TARGET_TAG_KEYS,
    init_osm_db,
    GCCPbfHandler,
    extract_pbf_to_cache,
)


class MockTag:
    def __init__(self, k: str, v: str):
        self.k = k
        self.v = v


class MockTags:
    def __init__(self, tag_dict: dict):
        self._dict = tag_dict
        self._tags = [MockTag(k, v) for k, v in tag_dict.items()]

    def get(self, key: str, default=None):
        return self._dict.get(key, default)

    def __contains__(self, key: str):
        return key in self._dict

    def __iter__(self):
        return iter(self._tags)

    def __bool__(self):
        return bool(self._dict)


class MockLocation:
    def __init__(self, lat: float, lon: float):
        self.lat = lat
        self.lon = lon


class MockNode:
    def __init__(self, node_id: int, lat: float, lon: float, tags: dict):
        self.id = node_id
        self.location = MockLocation(lat, lon)
        self.tags = MockTags(tags)


class MockWayNode:
    def __init__(self, lat: float, lon: float):
        self.lat = lat
        self.lon = lon


class MockWay:
    def __init__(self, way_id: int, nodes: list, tags: dict):
        self.id = way_id
        self.nodes = nodes
        self.tags = MockTags(tags)


class MockMember:
    def __init__(self, member_type: str, ref: int, role: str):
        self.type = member_type
        self.ref = ref
        self.role = role


class MockRelation:
    def __init__(self, rel_id: int, tags: dict, members: list):
        self.id = rel_id
        self.tags = MockTags(tags)
        self.members = members


def test_target_tag_keys():
    """Verify target tag keys include primary OSM physical and amenity features."""
    assert "amenity" in TARGET_TAG_KEYS
    assert "historic" in TARGET_TAG_KEYS
    assert "tourism" in TARGET_TAG_KEYS
    assert "place" in TARGET_TAG_KEYS
    assert "building" in TARGET_TAG_KEYS
    assert "natural" in TARGET_TAG_KEYS


def test_init_osm_db(tmp_path, monkeypatch):
    """Verify init_osm_db creates all required tables and indexes."""
    test_db = str(tmp_path / "test_osm.db")
    monkeypatch.setattr(pbf_extractor, "OSM_CACHE_DB", test_db)

    init_osm_db()

    conn = sqlite3.connect(test_db)
    cursor = conn.cursor()
    cursor.execute("SELECT name FROM sqlite_master WHERE type='table'")
    tables = {row[0] for row in cursor.fetchall()}

    assert "meta" in tables
    assert "osm_linked" in tables
    assert "osm_candidates" in tables
    assert "osm_relation_members" in tables

    # Verify column layout for osm_linked
    cursor.execute("PRAGMA table_info(osm_linked)")
    cols = [col[1] for col in cursor.fetchall()]
    assert cols == [
        "osm_type", "osm_id", "lat", "lon", "qid",
        "name", "name_ar", "name_en", "main_key", "main_val", "tags_json"
    ]
    conn.close()


def test_handler_node_linked_vs_candidate(tmp_path, monkeypatch):
    """Verify node extraction differentiates between linked entities and candidate POIs."""
    test_db = str(tmp_path / "test_handler.db")
    monkeypatch.setattr(pbf_extractor, "OSM_CACHE_DB", test_db)
    init_osm_db()

    handler = GCCPbfHandler(batch_size=10)

    # 1. Linked Node (has wikidata=*)
    node_linked = MockNode(101, 24.5, 46.5, {
        "wikidata": "Q12345",
        "name": "King Abdulaziz Center",
        "name:ar": "مركز الملك عبد العزيز",
        "amenity": "cultural_center"
    })
    handler.node(node_linked)

    # 2. Candidate Node (no wikidata, has target tag + name)
    node_cand = MockNode(102, 24.6, 46.6, {
        "amenity": "hospital",
        "name": "Al Noor Hospital",
        "name:ar": "مستشفى النور"
    })
    handler.node(node_cand)

    # 3. Node outside GCC bounds (lat 51.5 in London)
    node_oob = MockNode(103, 51.5, -0.1, {
        "wikidata": "Q84",
        "name": "London Point"
    })
    handler.node(node_oob)

    # 4. Untagged node or node without relevant tags/name
    node_irrelevant = MockNode(104, 24.7, 46.7, {"highway": "traffic_signals"})
    handler.node(node_irrelevant)

    handler.close()

    # Query DB to verify
    conn = sqlite3.connect(test_db)
    cur = conn.cursor()

    cur.execute("SELECT osm_id, qid, main_key, main_val FROM osm_linked")
    linked_rows = cur.fetchall()
    assert len(linked_rows) == 1
    assert linked_rows[0][0] == 101
    assert linked_rows[0][1] == "Q12345"

    cur.execute("SELECT osm_id, main_key, main_val, tags_json FROM osm_candidates")
    cand_rows = cur.fetchall()
    assert len(cand_rows) == 1
    assert cand_rows[0][0] == 102
    assert cand_rows[0][1] == "amenity"
    assert cand_rows[0][2] == "hospital"
    assert '"amenity": "hospital"' in cand_rows[0][3]

    conn.close()


def test_handler_way_centroid(tmp_path, monkeypatch):
    """Verify way extraction calculates centroid and handles linked vs candidate ways."""
    test_db = str(tmp_path / "test_way.db")
    monkeypatch.setattr(pbf_extractor, "OSM_CACHE_DB", test_db)
    init_osm_db()

    handler = GCCPbfHandler(batch_size=10)

    # Way with 4 corners (forming square around lat 24.0, lon 45.0)
    nodes = [
        MockWayNode(23.9, 44.9),
        MockWayNode(24.1, 44.9),
        MockWayNode(24.1, 45.1),
        MockWayNode(23.9, 45.1),
    ]
    way = MockWay(501, nodes, {
        "wikidata": "Q9876",
        "name": "National Park",
        "leisure": "park"
    })
    handler.way(way)
    handler.close()

    conn = sqlite3.connect(test_db)
    cur = conn.cursor()
    cur.execute("SELECT osm_id, lat, lon, qid FROM osm_linked WHERE osm_type='w'")
    rows = cur.fetchall()
    assert len(rows) == 1
    assert rows[0][0] == 501
    assert pytest.approx(rows[0][1], 0.01) == 24.0
    assert pytest.approx(rows[0][2], 0.01) == 45.0
    assert rows[0][3] == "Q9876"
    conn.close()


def test_handler_relation_members(tmp_path, monkeypatch):
    """Verify relation members are extracted and recorded."""
    test_db = str(tmp_path / "test_rel.db")
    monkeypatch.setattr(pbf_extractor, "OSM_CACHE_DB", test_db)
    init_osm_db()

    handler = GCCPbfHandler(batch_size=10)
    members = [
        MockMember("w", 1001, "outer"),
        MockMember("w", 1002, "inner"),
        MockMember("n", 2001, "admin_centre"),
    ]
    rel = MockRelation(9001, {
        "wikidata": "Q5555",
        "name": "Grand Mosque Complex",
        "amenity": "place_of_worship"
    }, members)
    handler.relation(rel)
    handler.close()

    conn = sqlite3.connect(test_db)
    cur = conn.cursor()
    cur.execute("SELECT member_type, member_id, role FROM osm_relation_members WHERE rel_id=9001 ORDER BY member_id")
    rows = cur.fetchall()
    assert len(rows) == 3
    assert rows[0] == ("w", 1001, "outer")
    assert rows[1] == ("w", 1002, "inner")
    assert rows[2] == ("n", 2001, "admin_centre")
    conn.close()


def test_extract_pbf_file_not_found(tmp_path, monkeypatch):
    """Verify extract_pbf_to_cache raises FileNotFoundError when no PBF exists."""
    test_db = str(tmp_path / "test_fnf.db")
    monkeypatch.setattr(pbf_extractor, "OSM_CACHE_DB", test_db)
    with pytest.raises(FileNotFoundError):
        extract_pbf_to_cache(pbf_path="/nonexistent/path/gcc.osm.pbf")


def test_find_rust_extractor_env_controls(tmp_path, monkeypatch):
    """PBF_EXTRACTOR_USE_PY forces Python; PBF_EXTRACTOR_RS_BIN overrides discovery."""
    fake = tmp_path / "pbf_extractor_rs_fake"
    fake.write_text("")
    monkeypatch.setenv("PBF_EXTRACTOR_RS_BIN", str(fake))
    monkeypatch.delenv("PBF_EXTRACTOR_USE_PY", raising=False)
    assert pbf_extractor.find_rust_extractor() == str(fake)

    monkeypatch.setenv("PBF_EXTRACTOR_RS_BIN", str(tmp_path / "missing"))
    assert pbf_extractor.find_rust_extractor() is None

    monkeypatch.setenv("PBF_EXTRACTOR_RS_BIN", str(fake))
    monkeypatch.setenv("PBF_EXTRACTOR_USE_PY", "1")
    assert pbf_extractor.find_rust_extractor() is None


def test_find_rust_extractor_default_location_is_isolated(tmp_path, monkeypatch):
    """Without env vars the binary is looked up under BASE_DIR/rust/pbf_extractor_rs/target/release."""
    monkeypatch.delenv("PBF_EXTRACTOR_RS_BIN", raising=False)
    monkeypatch.delenv("PBF_EXTRACTOR_USE_PY", raising=False)
    monkeypatch.setattr(pbf_extractor, "BASE_DIR", str(tmp_path))
    assert pbf_extractor.find_rust_extractor() is None
    exe = "pbf_extractor_rs.exe" if os.name == "nt" else "pbf_extractor_rs"
    built = tmp_path / "rust" / "pbf_extractor_rs" / "target" / "release" / exe
    built.parent.mkdir(parents=True)
    built.write_text("")
    assert pbf_extractor.find_rust_extractor() == str(built)


class _Proc:
    def __init__(self, code=0, out="", err=""):
        self.returncode, self.stdout, self.stderr = code, out, err


def test_run_rust_extractor_parses_last_stdout_line(monkeypatch):
    monkeypatch.setattr(pbf_extractor.subprocess, "run", lambda *a, **k: _Proc(0, 'noise\n{"linked": 1, "total_s": 0.5}\n'))
    assert pbf_extractor.run_rust_extractor("x", "p.pbf") == {"linked": 1, "total_s": 0.5}


@pytest.mark.parametrize("proc", [_Proc(1, "", "boom"), _Proc(0, "", ""), _Proc(0, "not json", "")])
def test_run_rust_extractor_errors_become_runtime_error(monkeypatch, proc):
    monkeypatch.setattr(pbf_extractor.subprocess, "run", lambda *a, **k: proc)
    with pytest.raises(RuntimeError):
        pbf_extractor.run_rust_extractor("x", "p.pbf")


def test_extract_falls_back_to_python_when_rust_fails(tmp_path, monkeypatch):
    """A failing Rust binary must not leave the cache empty: pyosmium runs instead."""
    monkeypatch.setattr(pbf_extractor, "OSM_CACHE_DB", str(tmp_path / "fb.db"))
    pbf = tmp_path / "x.osm.pbf"
    pbf.write_bytes(b"")
    monkeypatch.setattr(pbf_extractor, "assert_not_history_file", lambda p: None)
    monkeypatch.setattr(pbf_extractor, "find_rust_extractor", lambda: "rust.exe")

    def boom(exe, path):
        raise RuntimeError("exit 1")

    ran = []

    class FakeHandler:
        def apply_file(self, *a, **k):
            ran.append("py")

        def close(self):
            pass

    monkeypatch.setattr(pbf_extractor, "run_rust_extractor", boom)
    monkeypatch.setattr(pbf_extractor, "GCCPbfHandler", FakeHandler)
    pbf_extractor.extract_pbf_to_cache(str(pbf), force_reparse=True)
    assert ran == ["py"]


def test_rust_and_python_target_keys_stay_in_sync():
    """The Rust binary hard-codes TARGET_TAG_KEYS; fail loudly if the lists drift."""
    src = (pathlib.Path(__file__).resolve().parent.parent / "rust" / "pbf_extractor_rs" / "src" / "main.rs").read_text(encoding="utf-8")
    block = re.search(r"const TARGET_TAG_KEYS: \[&str; \d+\] = \[(.*?)\];", src, re.S).group(1)
    assert tuple(re.findall(r'"([a-z_]+)"', block)) == TARGET_TAG_KEYS


def test_run_rust_extractor_timeout_becomes_runtime_error(monkeypatch):
    def hang(*a, **k):
        raise pbf_extractor.subprocess.TimeoutExpired(cmd="x", timeout=5)

    monkeypatch.setattr(pbf_extractor.subprocess, "run", hang)
    with pytest.raises(RuntimeError, match="timed out"):
        pbf_extractor.run_rust_extractor("x", "p.pbf")


def test_run_rust_extractor_decodes_with_replace(monkeypatch):
    seen = {}

    def fake(*a, **k):
        seen.update(k)
        return _Proc(0, '{"total_s": 1}\n', "")

    monkeypatch.setattr(pbf_extractor.subprocess, "run", fake)
    pbf_extractor.run_rust_extractor("x", "p.pbf")
    assert seen["errors"] == "replace" and seen["timeout"] > 0


def test_fallback_clears_rows_rust_committed_before_failing(tmp_path, monkeypatch):
    """Rust may commit and then fail; stale Rust-only rows must not survive the pyosmium fallback."""
    db = str(tmp_path / "stale.db")
    monkeypatch.setattr(pbf_extractor, "OSM_CACHE_DB", db)
    pbf = tmp_path / "x.osm.pbf"
    pbf.write_bytes(b"")
    monkeypatch.setattr(pbf_extractor, "assert_not_history_file", lambda p: None)
    monkeypatch.setattr(pbf_extractor, "find_rust_extractor", lambda: "rust.exe")

    def commit_then_fail(exe, path):
        conn = sqlite3.connect(db)
        conn.execute("INSERT INTO osm_linked (osm_type, osm_id, lat, lon, qid) VALUES ('n', 99, 1.0, 2.0, 'Q1')")
        conn.commit()
        conn.close()
        raise RuntimeError("bad stdout after commit")

    class FakeHandler:
        def apply_file(self, *a, **k):
            pass

        def close(self):
            pass

    monkeypatch.setattr(pbf_extractor, "run_rust_extractor", commit_then_fail)
    monkeypatch.setattr(pbf_extractor, "GCCPbfHandler", FakeHandler)
    pbf_extractor.extract_pbf_to_cache(str(pbf), force_reparse=True)
    conn = sqlite3.connect(db)
    assert conn.execute("SELECT COUNT(*) FROM osm_linked").fetchone()[0] == 0
    conn.close()


def test_rust_python_parity_on_tiny_fixture():
    """Both backends must produce identical rows on the committed fixture (skipped without the binary)."""
    import subprocess
    import sys

    root = pathlib.Path(__file__).resolve().parent.parent
    fixture = root / "tests" / "fixtures" / "tiny_gcc.osm.pbf"
    script = root / "rust" / "pbf_extractor_rs" / "verify_parity.py"
    proc = subprocess.run([sys.executable, str(script), str(fixture)], capture_output=True, text=True,
                          encoding="utf-8", errors="replace", cwd=str(root))
    if proc.returncode == 2:
        pytest.skip("Rust binary not built")
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "PARITY OK" in proc.stdout
    # Guard against a vacuous pass: the fixture must produce rows in every table.
    for table in ("osm_linked", "osm_candidates", "osm_relation_members"):
        m = re.search(rf"{table}: python=(\d+) rust=(\d+)", proc.stdout)
        assert m and int(m.group(1)) > 0 and m.group(1) == m.group(2)


def test_rust_and_python_brand_keys_stay_in_sync():
    from pipeline.pbf_extractor import BRAND_KEYS
    root = pathlib.Path(__file__).resolve().parent.parent
    src = (root / "rust" / "pbf_extractor_rs" / "src" / "main.rs").read_text(encoding="utf-8")
    listed = re.search(r"const BRAND_KEYS: \[&str; \d+\] = \[(.*?)\];", src, re.S).group(1)
    assert tuple(re.findall(r'"([^"]+)"', listed)) == BRAND_KEYS


def test_rust_and_python_bbox_stay_in_sync():
    """Both backends hard-code the GCC sanity bbox; fail loudly if they drift."""
    root = pathlib.Path(__file__).resolve().parent.parent
    rs = (root / "rust" / "pbf_extractor_rs" / "src" / "main.rs").read_text(encoding="utf-8")
    py = (root / "pipeline" / "pbf_extractor.py").read_text(encoding="utf-8")
    m = re.search(r"fn in_gcc_bbox.*?\((\d+\.\d+)\.\.=(\d+\.\d+)\)\.contains\(&lat\).*?\((\d+\.\d+)\.\.=(\d+\.\d+)\)\.contains\(&lon\)", rs, re.S)
    assert m, "in_gcc_bbox not found in main.rs"
    expected = tuple(float(x) for x in m.groups())
    found = re.findall(r"(\d+\.\d+) <= lat <= (\d+\.\d+) and (\d+\.\d+) <= lon <= (\d+\.\d+)", py)
    assert found, "bbox check not found in pbf_extractor.py"
    for f in found:
        assert tuple(float(x) for x in f) == expected
    # Both round coordinates to 6 decimals
    assert "{:.6}" in rs and "round(" in py and ", 6)" in py


@pytest.mark.parametrize("backend", ["rust", "python"])
def test_interrupted_reparse_is_not_taken_for_a_current_cache(tmp_path, monkeypatch, backend):
    db = str(tmp_path / "int.db")
    monkeypatch.setattr(pbf_extractor, "OSM_CACHE_DB", db)
    pbf = tmp_path / "x.osm.pbf"
    pbf.write_bytes(b"")
    monkeypatch.setattr(pbf_extractor, "assert_not_history_file", lambda p: None)
    monkeypatch.setattr(pbf_extractor, "find_rust_extractor", lambda: "rust.exe" if backend == "rust" else None)
    scans = []

    def scan(*a, **k):
        scans.append(1)
        conn = sqlite3.connect(db)
        conn.execute("INSERT INTO osm_linked (osm_type, osm_id, lat, lon, qid) VALUES ('n', 1, 24.0, 46.0, 'Q1')")
        conn.commit()
        conn.close()
        if len(scans) == 2:
            raise KeyboardInterrupt
        return {}

    class FakeHandler:
        apply_file = scan

        def close(self):
            pass

    monkeypatch.setattr(pbf_extractor, "run_rust_extractor", scan)
    monkeypatch.setattr(pbf_extractor, "GCCPbfHandler", FakeHandler)
    extract_pbf_to_cache(str(pbf))
    extract_pbf_to_cache(str(pbf))
    assert len(scans) == 1  # an intact cache is still reused
    with pytest.raises(KeyboardInterrupt):
        extract_pbf_to_cache(str(pbf), force_reparse=True)
    extract_pbf_to_cache(str(pbf))
    assert len(scans) == 3


def test_a_cache_without_the_link_columns_is_scanned_again(tmp_path, monkeypatch):
    import pipeline.pbf_extractor as pe
    monkeypatch.setattr(pe, "OSM_CACHE_DB", str(tmp_path / "osm.db"))
    conn = sqlite3.connect(tmp_path / "osm.db")
    conn.execute("CREATE TABLE osm_candidates (osm_type TEXT, osm_id INTEGER)")
    conn.execute("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)")
    conn.execute("INSERT INTO meta VALUES ('pbf_mtime', '1')")
    conn.commit()
    conn.close()
    init_osm_db()
    conn = sqlite3.connect(tmp_path / "osm.db")
    assert {"wikipedia", "website", "tags_json"} <= {r[1] for r in conn.execute("PRAGMA table_info(osm_candidates)")}
    assert conn.execute("SELECT COUNT(*) FROM meta").fetchone() == (0,)
    conn.close()


@pytest.mark.parametrize("tags, expected", [
    ({"wikipedia": "en:A", "wikipedia:ar": "ب", "website": "a.sa", "contact:website": "b.sa"}, ("en:A", "a.sa")),
    ({"wikipedia:en": "A", "wikipedia:ar": "ب", "contact:website": "b.sa"}, ("ar:ب", "b.sa")),
    ({}, ("", "")),
])
def test_link_tags(tags, expected):
    from pipeline.pbf_extractor import link_tags
    assert link_tags(tags) == expected
