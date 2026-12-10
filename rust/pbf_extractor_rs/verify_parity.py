"""Runs the Python (pyosmium) and Rust extractors on one PBF into scratch DBs and diffs the rows.

Usage: python rust/pbf_extractor_rs/verify_parity.py [path/to/file.osm.pbf]
"""
import os
import sqlite3
import sys
import tempfile
import time

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, ROOT)

TABLES = {
    "osm_linked": "SELECT * FROM osm_linked ORDER BY osm_type, osm_id",
    "osm_candidates": "SELECT * FROM osm_candidates ORDER BY osm_type, osm_id",
    "osm_relation_members": "SELECT * FROM osm_relation_members ORDER BY rel_id, member_type, member_id, role",
}


def run(label: str, pbf: str, use_py: bool, db: str) -> float:
    os.environ["OSM_CACHE_DB"] = db
    os.environ["PBF_EXTRACTOR_USE_PY"] = "1" if use_py else "0"
    for m in [m for m in sys.modules if m.startswith("pipeline.pbf_extractor")]:
        del sys.modules[m]
    import importlib
    pbf_extractor = importlib.import_module("pipeline.pbf_extractor")
    t = time.time()
    pbf_extractor.extract_pbf_to_cache(pbf, force_reparse=True)
    dt = time.time() - t
    print(f"{label}: {dt:.1f}s")
    return dt


def main() -> int:
    from pipeline.config import find_pbf
    pbf = sys.argv[1] if len(sys.argv) > 1 else find_pbf()
    from pipeline.pbf_extractor import find_rust_extractor
    os.environ["PBF_EXTRACTOR_USE_PY"] = "0"
    if not find_rust_extractor():
        print("Rust binary not found: build it first (cargo build --release) or set PBF_EXTRACTOR_RS_BIN.")
        return 2
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
        py_db, rs_db = os.path.join(tmp, "py.db"), os.path.join(tmp, "rs.db")
        t_py = run("python", pbf, True, py_db)
        t_rs = run("rust  ", pbf, False, rs_db)
        print(f"speedup: {t_py / t_rs:.1f}x")
        a, b = sqlite3.connect(py_db), sqlite3.connect(rs_db)
        ok = True
        for name, q in TABLES.items():
            ra, rb = a.execute(q).fetchall(), b.execute(q).fetchall()
            sa, sb = set(ra), set(rb)
            print(f"{name}: python={len(ra):,} rust={len(rb):,} only_py={len(sa - sb):,} only_rust={len(sb - sa):,}")
            for tag, diff in (("py", sa - sb), ("rs", sb - sa)):
                for row in list(diff)[:3]:
                    print(f"   only-{tag}: {row[:10]}")
            ok &= ra == rb
        a.close(); b.close()
    print("PARITY OK" if ok else "PARITY MISMATCH")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
