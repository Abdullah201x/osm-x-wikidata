"""
High-Speed Local PBF Extractor for GCC OSM Data using pyosmium.
Extracts:
1. All OSM entities (nodes, ways & relations) tagged with `wikidata=*` (including malformed QIDs for QA).
2. Candidate POIs (nodes & ways with names and relevant feature tags).
3. Relation memberships and approximate centroids for relations carrying `wikidata=*`.
Stores results in local SQLite cache (`pipeline/osm_cache.db`).
"""

import os
import time
import json
import sqlite3
import subprocess
from typing import List, Optional, Tuple
import osmium

from pipeline.config import find_pbf, BASE_DIR

# OSM_CACHE_DB env var lets benchmarks/experiments use a scratch DB instead of the real cache.
OSM_CACHE_DB = os.environ.get("OSM_CACHE_DB") or os.path.join(BASE_DIR, "pipeline", "osm_cache.db")

TARGET_TAG_KEYS = (
    "amenity", "historic", "tourism", "place", "building",
    "leisure", "natural", "waterway", "aeroway", "man_made", "office",
    "shop", "healthcare", "craft", "boundary", "emergency",
    "highway", "railway", "landuse", "route", "public_transport",
    "power", "water", "bridge", "military", "barrier"
)

# Every kept object has `wikidata` or a TARGET_TAG_KEYS key; derived, never hand-maintained.
FILTER_KEYS = ("wikidata",) + TARGET_TAG_KEYS

# Kinds with brands or operators in NSI: pipeline/nsi.py needs all tags of these candidates.
BRAND_KEYS = ("amenity", "shop", "leisure", "tourism", "office", "healthcare", "craft")


def link_tags(tags) -> Tuple[str, str]:
    """(wikipedia, website) of an element without wikidata=*: the tags that can identify its item."""
    wikipedia = tags.get("wikipedia") or ""
    for lang in ("ar", "en"):
        if not wikipedia and tags.get(f"wikipedia:{lang}"):
            wikipedia = f"{lang}:{tags.get(f'wikipedia:{lang}')}"
    return wikipedia, tags.get("website") or tags.get("contact:website") or ""


def brand_tags_json(tags) -> str:
    """All tags of a candidate that may be a brand's branch, else ''."""
    if not any(k in tags for k in BRAND_KEYS):
        return ""
    return json.dumps({t.k: t.v for t in tags}, ensure_ascii=False)


def assert_not_history_file(pbf_path: str) -> None:
    """Raise if the PBF is a full-history (.osh) file: duplicate IDs, deleted objects, 2x slower."""
    reader = osmium.io.Reader(pbf_path, osmium.osm.osm_entity_bits.NOTHING)
    try:
        if reader.header().has_multiple_object_versions:
            raise ValueError(f"{pbf_path} is a history file; use an .osm.pbf")
    finally:
        reader.close()


def find_rust_extractor() -> Optional[str]:
    """Path to the compiled pbf_extractor_rs binary, or None (set PBF_EXTRACTOR_USE_PY=1 to force Python)."""
    if os.environ.get("PBF_EXTRACTOR_USE_PY") == "1":
        return None
    override = os.environ.get("PBF_EXTRACTOR_RS_BIN")
    if override:
        return override if os.path.isfile(override) else None
    exe = "pbf_extractor_rs.exe" if os.name == "nt" else "pbf_extractor_rs"
    path = os.path.join(BASE_DIR, "rust", "pbf_extractor_rs", "target", "release", exe)
    return path if os.path.isfile(path) else None


def _rust_timeout() -> float:
    """Seconds before a hung Rust scan is killed (PBF_EXTRACTOR_RS_TIMEOUT, default 30 min)."""
    try:
        return float(os.environ.get("PBF_EXTRACTOR_RS_TIMEOUT", "1800"))
    except ValueError:
        return 1800.0


def run_rust_extractor(exe: str, pbf_path: str) -> dict:
    """Scan the PBF into OSM_CACHE_DB with the Rust binary; returns its JSON summary."""
    try:
        proc = subprocess.run(
            [exe, "--pbf", pbf_path, "--db", OSM_CACHE_DB],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=_rust_timeout(),
        )
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError(f"pbf_extractor_rs timed out after {exc.timeout:.0f}s") from exc
    if proc.stderr.strip() and proc.returncode == 0:
        print(f"  [OSM Parser] Rust stderr: {proc.stderr.strip()}")
    if proc.returncode != 0:
        raise RuntimeError(f"pbf_extractor_rs failed (exit {proc.returncode}): {proc.stderr.strip()}")
    try:
        return json.loads(proc.stdout.strip().splitlines()[-1])
    except (IndexError, ValueError) as exc:
        raise RuntimeError(f"pbf_extractor_rs printed no valid JSON summary: {proc.stdout!r}") from exc


def init_osm_db():
    conn = sqlite3.connect(OSM_CACHE_DB)
    cursor = conn.cursor()
    cursor.execute("PRAGMA journal_mode=WAL")
    cursor.execute("PRAGMA synchronous=NORMAL")

    cursor.execute("""
    CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT
    )
    """)

    cursor.execute("""
    CREATE TABLE IF NOT EXISTS osm_linked (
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

    # Caches made before 2026-12-30 lack the wikipedia, website or tags_json column: drop the table and scan again.
    columns = {r[1] for r in cursor.execute("PRAGMA table_info(osm_candidates)")}
    if columns and "tags_json" not in columns:
        cursor.execute("DROP TABLE osm_candidates")
        cursor.execute("DELETE FROM meta WHERE key = 'pbf_mtime'")

    cursor.execute("""
    CREATE TABLE IF NOT EXISTS osm_candidates (
        osm_type TEXT NOT NULL,
        osm_id INTEGER NOT NULL,
        lat REAL NOT NULL,
        lon REAL NOT NULL,
        name TEXT,
        name_ar TEXT,
        name_en TEXT,
        main_key TEXT,
        main_val TEXT,
        wikipedia TEXT,
        website TEXT,
        tags_json TEXT,
        PRIMARY KEY (osm_type, osm_id)
    )
    """)

    cursor.execute("""
    CREATE TABLE IF NOT EXISTS osm_relation_members (
        rel_id INTEGER NOT NULL,
        member_type TEXT NOT NULL,
        member_id INTEGER NOT NULL,
        role TEXT,
        PRIMARY KEY (rel_id, member_type, member_id, role)
    )
    """)

    cursor.execute("CREATE INDEX IF NOT EXISTS idx_linked_qid ON osm_linked(qid)")
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_linked_lat_lon ON osm_linked(lat, lon)")
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_cand_lat_lon ON osm_candidates(lat, lon)")
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_cand_name ON osm_candidates(name)")
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_cand_name_ar ON osm_candidates(name_ar)")
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_rel_members_ref ON osm_relation_members(member_type, member_id)")

    conn.commit()
    conn.close()

class GCCPbfHandler(osmium.SimpleHandler):
    """
    Scans the GCC .osm.pbf file and extracts both linked objects, candidate POIs,
    and relation memberships for relations carrying wikidata=*.
    """
    def __init__(self, batch_size: int = 50000):
        super().__init__()
        self.batch_size = batch_size
        self.linked_batch: List[Tuple] = []
        self.candidate_batch: List[Tuple] = []
        self.rel_members_batch: List[Tuple] = []
        self.conn = sqlite3.connect(OSM_CACHE_DB)
        self.cursor = self.conn.cursor()
        self.total_linked = 0
        self.total_candidates = 0

    def _flush(self):
        if self.linked_batch:
            self.cursor.executemany("""
            INSERT OR REPLACE INTO osm_linked VALUES (?,?,?,?,?,?,?,?,?,?,?)
            """, self.linked_batch)
            self.total_linked += len(self.linked_batch)
            self.linked_batch.clear()

        if self.candidate_batch:
            self.cursor.executemany("""
            INSERT OR REPLACE INTO osm_candidates VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
            """, self.candidate_batch)
            self.total_candidates += len(self.candidate_batch)
            self.candidate_batch.clear()

        if self.rel_members_batch:
            self.cursor.executemany("""
            INSERT OR IGNORE INTO osm_relation_members VALUES (?,?,?,?)
            """, self.rel_members_batch)
            self.rel_members_batch.clear()

        self.conn.commit()

    def node(self, n):
        tags = n.tags
        if not tags:
            return

        try:
            lon, lat = n.location.lon, n.location.lat
        except osmium.InvalidLocationError:
            return

        # Basic GCC bounding box sanity check: lat 12-34, lon 33-61
        if not (12.0 <= lat <= 34.0 and 33.0 <= lon <= 61.0):
            return

        # Only `wikidata` links the element itself; brand:/operator:wikidata point at the chain/operator item
        wd = tags.get('wikidata')
        name = tags.get('name') or tags.get('brand') or tags.get('operator')
        name_ar = tags.get('name:ar') or tags.get('brand:ar')
        name_en = tags.get('name:en') or tags.get('brand:en')

        # Find primary feature tag
        main_k = ""
        main_v = ""
        for k in TARGET_TAG_KEYS:
            if k in tags:
                main_k = k
                main_v = tags.get(k, "")
                break

        if wd and wd.strip():
            # Linked entity (canonical or malformed)
            tags_dict = {t.k: t.v for t in tags}
            self.linked_batch.append((
                'n', n.id, round(lat, 6), round(lon, 6), wd.strip(),
                name or "", name_ar or "", name_en or "",
                main_k, main_v, json.dumps(tags_dict, ensure_ascii=False)
            ))
        elif main_k and (name or name_ar or name_en):
            # Candidate POI without wikidata
            self.candidate_batch.append((
                'n', n.id, round(lat, 6), round(lon, 6),
                name or "", name_ar or "", name_en or "",
                main_k, main_v, *link_tags(tags), brand_tags_json(tags)
            ))

        if len(self.linked_batch) >= self.batch_size or len(self.candidate_batch) >= self.batch_size:
            self._flush()

    def way(self, w):
        tags = w.tags
        if not tags:
            return

        # Only `wikidata` links the element itself; brand:/operator:wikidata point at the chain/operator item
        wd = tags.get('wikidata')
        main_k = ""
        main_v = ""
        for k in TARGET_TAG_KEYS:
            if k in tags:
                main_k = k
                main_v = tags.get(k, "")
                break

        name = tags.get('name') or tags.get('brand') or tags.get('operator')
        name_ar = tags.get('name:ar') or tags.get('brand:ar')
        name_en = tags.get('name:en') or tags.get('brand:en')

        # Only process if it has wikidata or is a candidate POI
        has_wd = bool(wd and wd.strip())
        is_cand = bool(main_k and (name or name_ar or name_en))
        if not has_wd and not is_cand:
            return

        # Compute centroid from way nodes
        try:
            nodes = w.nodes
            n_nodes = len(nodes)
            if n_nodes == 0:
                return
            sum_lat = 0.0
            sum_lon = 0.0
            valid_nodes = 0
            for node in nodes:
                try:
                    sum_lat += node.lat
                    sum_lon += node.lon
                    valid_nodes += 1
                except osmium.InvalidLocationError:
                    pass

            if valid_nodes == 0:
                return

            lat = sum_lat / valid_nodes
            lon = sum_lon / valid_nodes
        except Exception:
            return

        if not (12.0 <= lat <= 34.0 and 33.0 <= lon <= 61.0):
            return

        if has_wd:
            tags_dict = {t.k: t.v for t in tags}
            self.linked_batch.append((
                'w', w.id, round(lat, 6), round(lon, 6), wd.strip(),
                name or "", name_ar or "", name_en or "",
                main_k, main_v, json.dumps(tags_dict, ensure_ascii=False)
            ))
        elif is_cand:
            self.candidate_batch.append((
                'w', w.id, round(lat, 6), round(lon, 6),
                name or "", name_ar or "", name_en or "",
                main_k, main_v, *link_tags(tags), brand_tags_json(tags)
            ))

        if len(self.linked_batch) >= self.batch_size or len(self.candidate_batch) >= self.batch_size:
            self._flush()

    def relation(self, r):
        # Relations carrying wikidata=* are indexed for reverse QA & forward linking
        wd = r.tags.get('wikidata')
        if not (wd and wd.strip()):
            return

        tags = r.tags
        main_k = ""
        main_v = ""
        for k in TARGET_TAG_KEYS:
            if k in tags:
                main_k = k
                main_v = tags.get(k, "")
                break

        tags_dict = {t.k: t.v for t in tags}
        self.linked_batch.append((
            'r', r.id, 0.0, 0.0, wd.strip(),
            tags.get('name') or "", tags.get('name:ar') or "", tags.get('name:en') or "",
            main_k, main_v, json.dumps(tags_dict, ensure_ascii=False)
        ))

        for m in r.members:
            self.rel_members_batch.append((r.id, m.type, m.ref, m.role or ""))

        if len(self.linked_batch) >= self.batch_size or len(self.rel_members_batch) >= self.batch_size:
            self._flush()

    def close(self):
        self._flush()
        self.conn.close()

def _clear_cache_tables() -> None:
    """Empty the three extraction tables before a (re)scan (Rust or pyosmium).

    Also forgets the PBF mtime, so a scan that is interrupted is not taken for a current cache."""
    conn = sqlite3.connect(OSM_CACHE_DB)
    try:
        for table in ("osm_linked", "osm_candidates", "osm_relation_members"):
            conn.execute(f"DELETE FROM {table}")
        conn.execute("DELETE FROM meta WHERE key = 'pbf_mtime'")
        conn.commit()
    finally:
        conn.close()


def extract_pbf_to_cache(pbf_path: Optional[str] = None, force_reparse: bool = False) -> Tuple[int, int]:
    """
    Extracts linked entities and candidate POIs from the local PBF file into SQLite.
    Skips extraction if cache is up-to-date with PBF mtime.
    """
    init_osm_db()

    if not pbf_path:
        pbf_path = find_pbf()
    if not pbf_path or not os.path.exists(pbf_path):
        raise FileNotFoundError("Could not find a valid .osm.pbf file in project or 'update osm' directory.")

    assert_not_history_file(pbf_path)
    print(f"  [OSM Parser] Using PBF: {pbf_path}")
    pbf_mtime = str(os.path.getmtime(pbf_path))

    conn = sqlite3.connect(OSM_CACHE_DB)
    cursor = conn.cursor()
    cursor.execute("SELECT value FROM meta WHERE key = 'pbf_mtime'")
    row = cursor.fetchone()
    cached_mtime = row[0] if row else None

    cursor.execute("SELECT COUNT(*) FROM osm_linked")
    linked_count = cursor.fetchone()[0]
    cursor.execute("SELECT COUNT(*) FROM osm_candidates")
    cand_count = cursor.fetchone()[0]
    conn.close()

    if not force_reparse and cached_mtime == pbf_mtime and linked_count > 0:
        print(f"  [OSM Cache] Local PBF cache is current ({linked_count:,} linked, {cand_count:,} candidate POIs). Skipping reparse.")
        return linked_count, cand_count

    print(f"  [OSM Parser] Parsing {os.path.basename(pbf_path)} ({os.path.getsize(pbf_path) / (1024*1024):.1f} MB)...")
    start_time = time.time()

    _clear_cache_tables()

    # KeyFilter runs in C++ before the Python callbacks. The node-location handler runs
    # before filters, so untagged nodes are skipped yet way centroids still resolve.
    scanned = False
    rust_exe = find_rust_extractor()
    if rust_exe:
        try:
            summary = run_rust_extractor(rust_exe, pbf_path)
            print(f"  [OSM Parser] Rust scan: {summary.get('total_s', 0):.1f}s "
                  f"(pass1 {summary.get('pass1_s', 0):.1f}s, pass2 {summary.get('pass2_s', 0):.1f}s)")
            scanned = True
        except (RuntimeError, OSError) as exc:
            # Rust may have committed before failing (e.g. bad stdout, killed after commit),
            # so clear again to avoid keeping rows that pyosmium would not produce.
            print(f"  [OSM Parser] WARNING: Rust extractor failed ({exc}); falling back to pyosmium.")
            _clear_cache_tables()
    if not scanned:
        handler = GCCPbfHandler()
        handler.apply_file(
            pbf_path,
            locations=True,
            filters=[osmium.filter.KeyFilter(*FILTER_KEYS)],
        )
        handler.close()

    # Step 2: Compute approximate centroids for relations from linked/candidate members
    conn = sqlite3.connect(OSM_CACHE_DB)
    cursor = conn.cursor()
    cursor.execute("""
    UPDATE osm_linked
    SET lat = sub.avg_lat, lon = sub.avg_lon
    FROM (
        SELECT m.rel_id, ROUND(AVG(l.lat), 6) AS avg_lat, ROUND(AVG(l.lon), 6) AS avg_lon
        FROM osm_relation_members m
        JOIN osm_linked l ON l.osm_type = m.member_type AND l.osm_id = m.member_id
        WHERE l.lat != 0.0 AND l.lon != 0.0
        GROUP BY m.rel_id
    ) AS sub
    WHERE osm_linked.osm_type = 'r' AND osm_linked.osm_id = sub.rel_id AND osm_linked.lat = 0.0
    """)

    cursor.execute("""
    UPDATE osm_linked
    SET lat = sub.avg_lat, lon = sub.avg_lon
    FROM (
        SELECT m.rel_id, ROUND(AVG(c.lat), 6) AS avg_lat, ROUND(AVG(c.lon), 6) AS avg_lon
        FROM osm_relation_members m
        JOIN osm_candidates c ON c.osm_type = m.member_type AND c.osm_id = m.member_id
        WHERE c.lat != 0.0 AND c.lon != 0.0
        GROUP BY m.rel_id
    ) AS sub
    WHERE osm_linked.osm_type = 'r' AND osm_linked.osm_id = sub.rel_id AND osm_linked.lat = 0.0
    """)
    conn.commit()

    elapsed = time.time() - start_time

    # Record mtime
    cursor.execute("INSERT OR REPLACE INTO meta VALUES ('pbf_mtime', ?)", (pbf_mtime,))
    cursor.execute("INSERT OR REPLACE INTO meta VALUES ('pbf_file', ?)", (os.path.basename(pbf_path),))
    cursor.execute("INSERT OR REPLACE INTO meta VALUES ('last_parsed', ?)", (time.ctime(),))
    conn.commit()

    cursor.execute("SELECT COUNT(*) FROM osm_linked")
    linked_count = cursor.fetchone()[0]
    cursor.execute("SELECT COUNT(*) FROM osm_candidates")
    cand_count = cursor.fetchone()[0]
    cursor.execute("SELECT COUNT(*) FROM osm_relation_members")
    rel_mem_count = cursor.fetchone()[0]
    conn.close()

    print(f"  [OSM Parser] Finished in {elapsed:.1f}s. Extracted {linked_count:,} linked entities, {cand_count:,} candidates, {rel_mem_count:,} relation members.")
    return linked_count, cand_count
