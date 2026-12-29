"""
Reverse Analysis Engine: Audits and QA-Checks OSM Objects Carrying `wikidata=*`.
Categorizes linked objects into 4 actionable queues:
1. missing_backlink: 1-to-1 verified candidates where Wikidata lacks P11693/P10689/P402.
2. broken_osm_tag: Malformed QIDs, redirects, deleted entities, and wrong-key migrations (Q5 -> name:etymology:wikidata).
3. conflict: Multi-tagged QIDs (5 pre-classified buckets) and Wikidata ID collisions.
4. review_gap: Informational gaps (missing coordinates or missing Arabic label on Wikidata).
5. missing_tags, no_item: names an element lacks, and places without an item (pipeline/osm_gaps.py).
6. brand_tags: branches without the brand:wikidata that the Name Suggestion Index has (pipeline/brand_links.py).
7. place_issue: places mapped twice, and boundary labels without the boundary's item (pipeline/place_links.py).
"""

import os
import re
import json
import time
import math
import sqlite3
from typing import Dict, FrozenSet, List, Any, Optional, Tuple, Set
import requests

from pipeline.config import PIPELINE_DIR, DATA_DIR, GCC_COUNTRIES, P31_ONTOLOGY
from pipeline.arabic_normalizer import match_names_composite, normalize_arabic
from pipeline.physicality_filter import NON_MAPPABLE_P31
from pipeline.country_boundaries import get_country_matcher
from pipeline.jsonio import write_dataset
from pipeline.brand_links import brand_finding
from pipeline.nsi import load_nsi
from pipeline.osm_gaps import ItemIndex, NEW_ITEM_KINDS, drop_known_names, missing_tags_finding, no_item_findings
from pipeline.place_links import Place, duplicate_places, label_link
from pipeline.rejections import Rejection, describe_fix
from pipeline.wikidata_fetcher import NO_COORDS_TABLE

WIKIDATA_CACHE_DB = os.path.join(PIPELINE_DIR, "wikidata_cache.db")
OSM_CACHE_DB = os.environ.get("OSM_CACHE_DB") or os.path.join(PIPELINE_DIR, "osm_cache.db")

USER_AGENT = "OSMxWikidataLinker/2.0 (+https://wikidata.saudiosm.org/)"

RE_CANONICAL_QID = re.compile(r"^Q[1-9][0-9]*$")
RE_NUMERIC_ONLY = re.compile(r"^[1-9][0-9]*$")

# Classes representing brands, retail chains, and companies that belong in brand:wikidata / operator:wikidata
BRAND_OPERATOR_CLASSES = {
    "Q431289",    # brand
    "Q4830453",   # business enterprise / company
    "Q783794",    # company
    "Q507619",    # supermarket chain
    "Q161726",    # chain store
    "Q41298",     # magazine / media brand
}

# Where a company item is the brand on the sign, and where it is who runs the site. A company item on
# anything else (offices, districts, plain buildings) may be the right link, so a person decides.
BRAND_TAGS = {
    "shop": None,
    "amenity": {
        "atm", "bank", "bureau_de_change", "cafe", "car_rental", "car_wash", "charging_station", "cinema",
        "fast_food", "fuel", "ice_cream", "money_transfer", "pharmacy", "restaurant",
    },
    "tourism": {"apartment", "hotel", "motel"},
    "leisure": {"fitness_centre"},
}
OPERATOR_TAGS = {
    "man_made": None,
    "power": None,
    "landuse": {"industrial"},
    "amenity": {"parking", "post_box", "post_depot", "post_office", "shelter"},
}

# Wikimedia's own pages and bare names: never what an OSM element is. The other NON_MAPPABLE_P31 classes are
# events, which a battlefield or memorial may rightly link to.
NEVER_LINKABLE_P31 = {
    "Q4167410",   # disambiguation page
    "Q13406463",  # list article
    "Q4167836",   # category
    "Q101352",    # family name
}

# Incompatible physical domains for class_conflict detection
DOMAIN_CONFLICTS = {
    "highway": {"Q16970", "Q32815", "Q16917", "Q3914"}, # road tagged as mosque, church, hospital, school
    "amenity": {"Q34442", "Q532", "Q12284"},            # amenity tagged as road, village, city
}

# Bump the suffix to discard every cached row once, e.g. after a parsing bug has stored wrong statuses.
TAGGED_CACHE_TABLE = "tagged_qid_cache_v2"

def init_tagged_qid_cache(conn: sqlite3.Connection):
    cursor = conn.cursor()
    # v1 stored API errors as "missing" and redirects as "exists"
    cursor.execute("DROP TABLE IF EXISTS tagged_qid_cache")
    cursor.execute(f"""
    CREATE TABLE IF NOT EXISTS {TAGGED_CACHE_TABLE} (
        qid TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        redirect_target TEXT,
        lastrevid INTEGER,
        labels_json TEXT,
        descriptions_json TEXT,
        p31_json TEXT,
        p17_json TEXT,
        lat REAL,
        lon REAL,
        p11693_json TEXT,
        p10689_json TEXT,
        p402_json TEXT,
        dissolved TEXT,
        replaced_by TEXT,
        sitelinks_json TEXT,
        fetched_at INTEGER
    )
    """)
    cursor.execute(f"CREATE INDEX IF NOT EXISTS idx_tagged_fetched_v2 ON {TAGGED_CACHE_TABLE}(fetched_at)")
    conn.commit()

def _request_entities(session: requests.Session, batch: List[str]) -> Tuple[Optional[Dict[str, Any]], Set[str]]:
    """
    Requests one batch from wbgetentities. Returns (entities, missing QIDs); entities is None on failure.
    """
    pending = list(batch)
    missing: Set[str] = set()
    attempt = 0
    while pending and attempt < 4:
        url = (
            f"https://www.wikidata.org/w/api.php?action=wbgetentities"
            f"&ids={'|'.join(pending)}&props=info|labels|descriptions|claims|sitelinks"
            f"&languages=ar|en&redirects=yes&format=json"
        )
        delay = 1.5 * (attempt + 1)
        try:
            resp = session.get(url, timeout=12)
            if resp.status_code == 429 or resp.status_code == 503:
                delay = int(resp.headers.get("Retry-After", 2 * (attempt + 1)))
            elif resp.status_code == 200:
                data = resp.json()
                error = data.get("error")
                if not error and "entities" in data:
                    return data["entities"], missing
                # One nonexistent id fails the whole batch: drop it and ask for the rest again
                if error and error.get("code") == "no-such-entity" and error.get("id") in pending:
                    missing.add(error["id"])
                    pending.remove(error["id"])
                    continue
        except Exception:
            pass
        attempt += 1
        time.sleep(delay)
    return (None if pending else {}), missing

def fetch_tagged_qids_batch(
    qids: List[str],
    conn: sqlite3.Connection,
    force_refresh: bool = False,
    cache_ttl_seconds: int = 86400
) -> Dict[str, Dict[str, Any]]:
    """
    Fetches Wikidata entities for a list of QIDs in batches of 50.
    Caches results in TAGGED_CACHE_TABLE (24-hour TTL). A QID whose status could not be
    determined falls back to its expired cache row, or is left out of the result.
    """
    init_tagged_qid_cache(conn)
    now = int(time.time())
    result: Dict[str, Dict[str, Any]] = {}
    expired: Dict[str, Dict[str, Any]] = {}
    missing_qids: Set[str] = set()

    # Load from cache
    cursor = conn.cursor()
    chunk_size = 500
    for i in range(0, len(qids), chunk_size):
        chunk = qids[i:i + chunk_size]
        placeholders = ",".join("?" for _ in chunk)
        cursor.execute(f"""
        SELECT qid, status, redirect_target, lastrevid, labels_json, descriptions_json,
               p31_json, p17_json, lat, lon, p11693_json, p10689_json, p402_json,
               dissolved, replaced_by, sitelinks_json, fetched_at
        FROM {TAGGED_CACHE_TABLE}
        WHERE qid IN ({placeholders})
        """, chunk)
        for row in cursor.fetchall():
            q = row[0]
            fetched_at = row[16] or 0
            fresh = not force_refresh and (now - fetched_at) < cache_ttl_seconds
            if fresh or row[1] != "missing":
                (result if fresh else expired)[q] = {
                    "qid": q,
                    "status": row[1],
                    "redirect_target": row[2] or "",
                    "lastrevid": row[3] or 0,
                    "labels": json.loads(row[4] or "{}"),
                    "descriptions": json.loads(row[5] or "{}"),
                    "p31": json.loads(row[6] or "[]"),
                    "p17": json.loads(row[7] or "[]"),
                    "lat": row[8],
                    "lon": row[9],
                    "p11693": json.loads(row[10] or "[]"),
                    "p10689": json.loads(row[11] or "[]"),
                    "p402": json.loads(row[12] or "[]"),
                    "dissolved": row[13] or "",
                    "replaced_by": row[14] or "",
                    "sitelinks": json.loads(row[15] or "{}"),
                    "fetched_at": fetched_at
                }

    for q in qids:
        # Only query Wikidata API for canonical QIDs
        if RE_CANONICAL_QID.match(q) and q not in result:
            missing_qids.add(q)

    if not missing_qids:
        return result

    print(f"  [Wikidata API] Fetching {len(missing_qids):,} QIDs in batches of 50...")
    session = requests.Session()
    session.headers.update({"User-Agent": USER_AGENT})

    to_fetch = list(missing_qids)
    batch_size = 50
    db_batch = []

    for i in range(0, len(to_fetch), batch_size):
        batch = to_fetch[i:i + batch_size]
        entities, nonexistent = _request_entities(session, batch)
        if entities is None:
            print(f"  [Wikidata API WARNING] Failed batch {i//batch_size + 1}")
            entities = {}

        for req_qid in batch:
            ent = entities.get(req_qid)
            if ent is None and req_qid not in nonexistent:
                # Status unknown: never report this as a deleted entity
                if req_qid in expired:
                    result[req_qid] = expired[req_qid]
                continue

            redirect_target = ((ent or {}).get("redirects") or {}).get("to", "")
            if not ent or "missing" in ent:
                parsed = {
                    "qid": req_qid,
                    "status": "missing",
                    "redirect_target": "",
                    "lastrevid": 0,
                    "labels": {},
                    "descriptions": {},
                    "p31": [],
                    "p17": [],
                    "lat": None,
                    "lon": None,
                    "p11693": [],
                    "p10689": [],
                    "p402": [],
                    "dissolved": "",
                    "replaced_by": "",
                    "sitelinks": {},
                    "fetched_at": now
                }
            elif redirect_target:
                # With redirects=yes the target's data comes back under the requested id
                parsed = _parse_entity_claims(ent, req_qid, "redirect", redirect_target, now)
            else:
                parsed = _parse_entity_claims(ent, req_qid, "exists", "", now)

            result[req_qid] = parsed
            db_batch.append((
                parsed["qid"], parsed["status"], parsed["redirect_target"], parsed["lastrevid"],
                json.dumps(parsed["labels"], ensure_ascii=False),
                json.dumps(parsed["descriptions"], ensure_ascii=False),
                json.dumps(parsed["p31"], ensure_ascii=False),
                json.dumps(parsed["p17"], ensure_ascii=False),
                parsed["lat"], parsed["lon"],
                json.dumps(parsed["p11693"], ensure_ascii=False),
                json.dumps(parsed["p10689"], ensure_ascii=False),
                json.dumps(parsed["p402"], ensure_ascii=False),
                parsed["dissolved"], parsed["replaced_by"],
                json.dumps(parsed["sitelinks"], ensure_ascii=False),
                parsed["fetched_at"]
            ))

        time.sleep(0.1)

    if db_batch:
        cursor.executemany(f"""
        INSERT OR REPLACE INTO {TAGGED_CACHE_TABLE} VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        """, db_batch)
        conn.commit()

    return result

def _parse_entity_claims(ent: Dict, qid: str, status: str, redirect_target: str, now: int) -> Dict[str, Any]:
    claims = ent.get("claims", {})
    labels = {k: v["value"] for k, v in ent.get("labels", {}).items() if "value" in v}
    descs = {k: v["value"] for k, v in ent.get("descriptions", {}).items() if "value" in v}
    sitelinks = {k: v["title"] for k, v in ent.get("sitelinks", {}).items() if "title" in v}

    # P31 instance of
    p31_list = []
    for c in claims.get("P31", []):
        try:
            val = c["mainsnak"]["datavalue"]["value"]["id"]
            p31_list.append(val)
        except Exception:
            pass

    # P17 country
    p17_list = []
    for c in claims.get("P17", []):
        try:
            val = c["mainsnak"]["datavalue"]["value"]["id"]
            p17_list.append(val)
        except Exception:
            pass

    # P625 coordinates
    lat, lon = None, None
    for c in claims.get("P625", []):
        try:
            val = c["mainsnak"]["datavalue"]["value"]
            lat = round(float(val["latitude"]), 6)
            lon = round(float(val["longitude"]), 6)
            break
        except Exception:
            pass

    # External OSM identifiers
    def _extract_string_claims(prop: str) -> List[str]:
        vals = []
        for c in claims.get(prop, []):
            try:
                v = str(c["mainsnak"]["datavalue"]["value"]).strip()
                if v:
                    vals.append(v)
            except Exception:
                pass
        return vals

    p11693 = _extract_string_claims("P11693")  # node
    p10689 = _extract_string_claims("P10689")  # way
    p402 = _extract_string_claims("P402")      # relation

    # Dissolution (P576 end time / P582 date of official closure)
    dissolved = ""
    for prop in ("P576", "P582"):
        if prop in claims:
            try:
                time_val = claims[prop][0]["mainsnak"]["datavalue"]["value"]["time"]
                # extract year e.g. +2015-00-00T00:00:00Z -> 2015
                m = re.search(r"([0-9]{4})", time_val)
                if m:
                    dissolved = m.group(1)
                    break
            except Exception:
                pass

    # Replaced by (P1366)
    replaced_by = ""
    if "P1366" in claims:
        try:
            replaced_by = claims["P1366"][0]["mainsnak"]["datavalue"]["value"]["id"]
        except Exception:
            pass

    return {
        "qid": qid,
        "status": status,
        "redirect_target": redirect_target,
        "lastrevid": ent.get("lastrevid", 0),
        "labels": labels,
        "descriptions": descs,
        "p31": p31_list,
        "p17": p17_list,
        "lat": lat,
        "lon": lon,
        "p11693": p11693,
        "p10689": p10689,
        "p402": p402,
        "dissolved": dissolved,
        "replaced_by": replaced_by,
        "sitelinks": sitelinks,
        "fetched_at": now
    }

def haversine_distance_m(lat1: float, lon1: float, lat2: float, lon2: float) -> int:
    """Computes distance in meters between two lat/lon coordinates."""
    R = 6371000
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlambda = math.radians(lon2 - lon1)
    a = math.sin(dphi / 2)**2 + math.cos(phi1) * math.cos(phi2) * math.sin(dlambda / 2)**2
    c = 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))
    return int(R * c)

def normalize_malformed_qid(raw_val: str) -> Optional[str]:
    """Attempts to extract a canonical QID from malformed values (e.g. 'q851', URLs, numeric)."""
    if not raw_val:
        return None
    s = raw_val.strip()
    if RE_CANONICAL_QID.match(s):
        return s
    # Case lowercase q
    if RE_CANONICAL_QID.match(s.upper()):
        return s.upper()
    # Numeric only e.g. "851"
    if RE_NUMERIC_ONLY.match(s):
        return f"Q{s}"
    # Full URL or wikidata URI e.g. "https://www.wikidata.org/wiki/Q851" or "wd:Q851"
    found = {m.upper() for m in re.findall(r"\b(Q[1-9][0-9]*)\b", s, re.IGNORECASE)}
    # Several QIDs (e.g. "Q1;Q2"): picking one would silently drop the others
    return found.pop() if len(found) == 1 else None

class ReverseAnalyzer:
    """
    Analyzes OSM objects carrying `wikidata=*` against Wikidata entities.
    """
    def __init__(self, osm_conn: sqlite3.Connection, wd_conn: sqlite3.Connection):
        self.osm_conn = osm_conn
        self.wd_conn = wd_conn
        self.country_matcher = get_country_matcher()

        cursor = self.osm_conn.cursor()
        cursor.execute("""
        CREATE TABLE IF NOT EXISTS osm_relation_members (
            rel_id INTEGER NOT NULL,
            member_type TEXT NOT NULL,
            member_id INTEGER NOT NULL,
            role TEXT,
            PRIMARY KEY (rel_id, member_type, member_id, role)
        )
        """)
        self.osm_conn.commit()

    def load_country_linked_objects(self, target_country: str) -> List[Dict[str, Any]]:
        """
        Loads all objects from osm_linked, assigning country via the 3-tier waterfall.
        """
        target_country = target_country.upper()
        cursor = self.osm_conn.cursor()
        cursor.execute("""
        SELECT osm_type, osm_id, lat, lon, qid, name, name_ar, name_en, main_key, main_val, tags_json
        FROM osm_linked
        """)
        rows = cursor.fetchall()
        wd_coords = self._wikidata_coords(
            {normalize_malformed_qid(r[4]) for r in rows if r[2] == 0.0 or r[3] == 0.0}
        )

        matched_objects = []
        for r in rows:
            otype, oid, lat, lon, qid, name, name_ar, name_en, main_k, main_v, tags_raw = r
            try:
                tags = json.loads(tags_raw) if tags_raw else {}
            except Exception:
                tags = {}

            # OSM geometry, then tags, then Wikidata coordinates (relations without located members sit at 0,0)
            cc = self.country_matcher.resolve_country(
                lat, lon, osm_tags=tags, wd_item=wd_coords.get(normalize_malformed_qid(qid))
            )

            if cc == target_country:
                matched_objects.append({
                    "osm_type": otype,
                    "osm_id": oid,
                    "lat": lat,
                    "lon": lon,
                    "qid": qid.strip(),
                    "name": name or "",
                    "name_ar": name_ar or "",
                    "name_en": name_en or "",
                    "main_key": main_k or "",
                    "main_val": main_v or "",
                    "tags": tags,
                    "country": cc
                })

        return matched_objects

    def forward_items(self) -> Dict[str, Dict[str, Any]]:
        """Names and positions by QID from wikidata_cache, which the forward pass fills before reverse QA runs."""
        cursor = self.wd_conn.cursor()
        if not cursor.execute("SELECT 1 FROM sqlite_master WHERE name = 'wikidata_cache'").fetchone():
            return {}
        keys = ("qid", "lat", "lon", "name_ar", "name_en")
        return {r[0]: dict(zip(keys, r)) for r in cursor.execute(f"SELECT {', '.join(keys)} FROM wikidata_cache")}

    def find_places_without_item(self, country: str, items: Dict[str, Dict[str, Any]], skip: Set[str]) -> List[Dict]:
        """no_item findings for the country. `skip`: elements the forward pass already suggests for an item."""
        if not items:
            return []  # without Wikidata's items every place would look new
        known = [(i["lat"], i["lon"], i["name_ar"], i["name_en"]) for i in items.values()]
        if self.wd_conn.execute("SELECT 1 FROM sqlite_master WHERE name = ?", (NO_COORDS_TABLE,)).fetchone():
            for (text,) in self.wd_conn.execute(f"SELECT items FROM {NO_COORDS_TABLE}"):
                known += [(None, None, i["name_ar"], i["name_en"]) for i in json.loads(text)]
        # A linked element of the same name (the boundary of a town) is this place's item under another element
        known += self.osm_conn.execute("SELECT lat, lon, COALESCE(NULLIF(name_ar, ''), name), name_en FROM osm_linked").fetchall()
        kinds = " OR ".join("(main_key = ? AND main_val = ?)" for _ in NEW_ITEM_KINDS)
        rows = self.osm_conn.execute(f"""
        SELECT osm_type, osm_id, lat, lon, name, name_ar, name_en, main_key, main_val FROM osm_candidates
        WHERE ({kinds}) ORDER BY osm_type, osm_id
        """, [v for pair in NEW_ITEM_KINDS for v in pair]).fetchall()
        rows = [r for r in rows if self.country_matcher.resolve_country(r[2], r[3], osm_tags={}, wd_item=None) == country]
        return drop_known_names(no_item_findings(rows, ItemIndex(known), skip), GCC_COUNTRIES[country]["qid"])

    def find_brand_tags(self, country: str) -> List[Dict]:
        """brand_tags findings for the country."""
        nsi = load_nsi()
        south, west, north, east = GCC_COUNTRIES[country]["bbox"]
        found = []
        for table in ("osm_candidates", "osm_linked"):
            rows = self.osm_conn.execute(f"""
            SELECT osm_type, osm_id, lat, lon, name, name_ar, name_en, main_key, main_val, tags_json FROM {table}
            WHERE tags_json <> '' AND lat BETWEEN ? AND ? AND lon BETWEEN ? AND ? ORDER BY osm_type, osm_id
            """, (south - 0.1, north + 0.1, west - 0.1, east + 0.1))
            for row in rows:
                finding = brand_finding(Place(*row[:9], qid="").summary, json.loads(row[9]), country, nsi)
                # The exact country last: it is the slow check, and few rows get here
                if finding and self.country_matcher.resolve_country(row[2], row[3]) == country:
                    found.append(finding)
        return found

    def find_place_issues(self, country: str, linked: List[Dict[str, Any]], wd_entities: Dict[str, Dict[str, Any]],
                          distrusted: Set[str]) -> List[Dict]:
        """place_issue findings. `linked`: the country's linked objects; `distrusted`: those whose link is itself a finding."""
        fields = ("osm_type", "osm_id", "lat", "lon", "name", "name_ar", "name_en", "main_key", "main_val")
        places = {}
        for obj in linked:
            if obj["main_key"] == "place":
                place = Place(*(obj[f] for f in fields), qid=obj["qid"])
                places[place.ref] = place
        for row in self.osm_conn.execute(f"SELECT {', '.join(fields)} FROM osm_candidates WHERE main_key = 'place'"):
            if self.country_matcher.resolve_country(row[2], row[3]) == country:
                place = Place(*row, qid="")
                places[place.ref] = place
        found = duplicate_places(places.values())
        for obj in linked:
            ent = wd_entities.get(obj["qid"])
            if obj["osm_type"] != "r" or not ent or f"r{obj['osm_id']}" in distrusted:
                continue
            labels = self.osm_conn.execute(
                "SELECT member_type, member_id FROM osm_relation_members WHERE rel_id = ? AND role = 'label'", (obj["osm_id"],)
            ).fetchall()
            if len(labels) == 1:
                finding = label_link(obj, places.get(f"{labels[0][0]}{labels[0][1]}"), self._format_wd_summary(ent))
                if finding:
                    found.append(finding)
        return found

    def _wikidata_coords(self, qids: Set[Optional[str]]) -> Dict[str, Dict[str, float]]:
        """Coordinates by QID from wikidata_cache, which the forward pass fills before reverse QA runs."""
        cursor = self.wd_conn.cursor()
        if not cursor.execute("SELECT 1 FROM sqlite_master WHERE name = 'wikidata_cache'").fetchone():
            return {}
        wanted = sorted(q for q in qids if q)
        coords = {}
        for i in range(0, len(wanted), 500):
            chunk = wanted[i:i + 500]
            placeholders = ",".join("?" for _ in chunk)
            cursor.execute(f"SELECT qid, lat, lon FROM wikidata_cache WHERE qid IN ({placeholders})", chunk)
            coords.update({q: {"lat": lat, "lon": lon} for q, lat, lon in cursor.fetchall()})
        return coords

    def existing_osm_ids(self, objects: List[Dict[str, Any]], wd_entities: Dict[str, Dict[str, Any]]) -> Set[str]:
        """`objects` plus every element Wikidata points to that the OSM cache holds, tagged or not, in any country."""
        found = {f"{o['osm_type']}{o['osm_id']}" for o in objects}
        cursor = self.osm_conn.cursor()
        for ent in wd_entities.values():
            for otype, prop in (("n", "p11693"), ("w", "p10689"), ("r", "p402")):
                for oid in ent.get(prop, []):
                    if any(
                        cursor.execute(f"SELECT 1 FROM {table} WHERE osm_type = ? AND osm_id = ?", (otype, oid)).fetchone()
                        for table in ("osm_linked", "osm_candidates")
                    ):
                        found.add(f"{otype}{oid}")
        return found

    def preclassify_multi_tagged(self, objects: List[Dict[str, Any]]) -> Dict[str, Dict[str, Any]]:
        """
        Pre-classifies multi-tagged QIDs across the dataset into 6 buckets:
        1. relation_with_members (benign)
        2. split_linear_ways (benign linear ways e.g. Wadi Hanifah)
        3. place_node_plus_boundary_rel (benign)
        4. duplicate_poi_representation (low severity duplicate)
        5. parent_admin_pollution (high value error e.g. Jazan governorate on villages)
        6. shared_qid (objects near each other or without coordinates; needs a human look)
        """
        from collections import defaultdict
        qid_groups = defaultdict(list)
        for obj in objects:
            norm_q = normalize_malformed_qid(obj["qid"]) or obj["qid"]
            qid_groups[norm_q].append(obj)

        cursor = self.osm_conn.cursor()
        multi_info = {}

        for q, grp in qid_groups.items():
            if len(grp) <= 1:
                continue

            types = {o["osm_type"] for o in grp}
            has_rel = 'r' in types
            has_way = 'w' in types
            has_node = 'n' in types

            # Check 1: Relation with members
            # If 1 relation exists and ways/nodes are its members
            if has_rel and len(grp) >= 2:
                rel_objs = [o for o in grp if o["osm_type"] == 'r']
                if len(rel_objs) == 1:
                    rel_id = rel_objs[0]["osm_id"]
                    cursor.execute("SELECT member_type, member_id FROM osm_relation_members WHERE rel_id = ?", (rel_id,))
                    members = {(row[0], row[1]) for row in cursor.fetchall()}
                    non_rels = [o for o in grp if o["osm_type"] != 'r']
                    if members and all((o["osm_type"], o["osm_id"]) in members for o in non_rels):
                        multi_info[q] = {
                            "bucket": "relation_with_members",
                            "canonical_osm": f"r{rel_id}",
                            "count": len(grp)
                        }
                        continue

            # Check 2: Split linear ways (highway, railway, waterway, natural=valley) and their route relations
            if has_way and not has_node:
                linear_keys = {"highway", "railway", "waterway"}
                is_linear = all(
                    o["tags"].get("type") in {"route", "route_master", "waterway"} if o["osm_type"] == 'r'
                    else o["main_key"] in linear_keys or o["tags"].get("natural") == "valley"
                    for o in grp
                )
                if is_linear:
                    rels = [o for o in grp if o["osm_type"] == 'r']
                    multi_info[q] = {
                        "bucket": "relation_with_members" if len(rels) == 1 else "split_linear_ways",
                        "canonical_osm": f"r{rels[0]['osm_id']}" if len(rels) == 1 else None,
                        "count": len(grp)
                    }
                    continue

            # Check 3: Place node + boundary relation
            if len(grp) == 2 and has_node and has_rel:
                node_obj = next(o for o in grp if o["osm_type"] == 'n')
                rel_obj = next(o for o in grp if o["osm_type"] == 'r')
                if node_obj["main_key"] == "place" and rel_obj["tags"].get("boundary") == "administrative":
                    multi_info[q] = {
                        "bucket": "place_node_plus_boundary_rel",
                        "canonical_osm": f"r{rel_obj['osm_id']}",
                        "count": len(grp)
                    }
                    continue

            # Check 4: Duplicate POI representation (node + way within 150m)
            if len(grp) == 2 and has_node and has_way:
                n_obj = next(o for o in grp if o["osm_type"] == 'n')
                w_obj = next(o for o in grp if o["osm_type"] == 'w')
                if n_obj["lat"] != 0 and w_obj["lat"] != 0:
                    dist = haversine_distance_m(n_obj["lat"], n_obj["lon"], w_obj["lat"], w_obj["lon"])
                    if dist <= 150:
                        multi_info[q] = {
                            "bucket": "duplicate_poi_representation",
                            "canonical_osm": f"w{w_obj['osm_id']}", # prefer way
                            "count": len(grp)
                        }
                        continue

            # Check 5: Parent admin pollution (objects > 500m apart). Only a lone administrative relation is
            # a known owner; the tag may be moved only off objects far from it that do not share its name.
            located = [o for o in grp if o["lat"] != 0.0 and o["lon"] != 0.0]
            distant = any(self._distance_m(located[0], o) > 500 for o in located[1:])
            admin_rels = [
                o for o in grp if o["osm_type"] == 'r' and o["tags"].get("boundary") == "administrative"
            ]
            owner = admin_rels[0] if len(admin_rels) == 1 else None
            multi_info[q] = {
                "bucket": "parent_admin_pollution" if distant else "shared_qid",
                "canonical_osm": f"r{owner['osm_id']}" if owner else None,
                "count": len(grp)
            }

        return multi_info

    @staticmethod
    def _distance_m(a: Dict[str, Any], b: Dict[str, Any]) -> int:
        return haversine_distance_m(a["lat"], a["lon"], b["lat"], b["lon"])

    def audit_object(
        self,
        obj: Dict[str, Any],
        wd_entity: Optional[Dict[str, Any]],
        multi_info: Optional[Dict[str, Any]],
        existing_osm_ids: Set[str]
    ) -> List[Dict[str, Any]]:
        """
        Audits a single OSM object against Wikidata and produces QA results.
        Returns a list of finding items (usually 1, occasionally 2 if review_gap).
        """
        findings = []
        raw_qid = obj["qid"]
        norm_qid = normalize_malformed_qid(raw_qid)
        otype = obj["osm_type"]
        oid = obj["osm_id"]

        # Target external ID property on Wikidata
        target_prop = "P11693" if otype == 'n' else ("P10689" if otype == 'w' else "P402")

        # ---------------------------------------------------------
        # Category 1: Broken OSM Tag (Fix is on OSM)
        # ---------------------------------------------------------
        if not RE_CANONICAL_QID.match(raw_qid):
            reasons = [f"Tag value '{raw_qid}' does not match canonical QID pattern"]
            status = wd_entity["status"] if norm_qid and wd_entity else ""
            fix = {"target": "osm", "action": "replace_tag", "tag": "wikidata", "value": norm_qid or ""}
            if status == "missing":
                reasons.append(f"Wikidata entity {norm_qid} does not exist or has been deleted")
                fix.update(action="remove_tag", value="")
            elif status == "redirect":
                reasons.append(f"Wikidata entity {norm_qid} redirects to {wd_entity['redirect_target']}")
                fix["value"] = wd_entity["redirect_target"]
            elif not norm_qid:
                # A list or a mistyped id still holds information; only plain junk may be removed
                fix = self._review_fix(raw_qid) if re.search(r"[1-9]", raw_qid) else {**fix, "action": "remove_tag"}
            findings.append({
                "osm_type": otype,
                "osm_id": oid,
                "qid": raw_qid,
                "kind": "broken_osm_tag",
                "subkind": "malformed_qid",
                "confidence": 1.0,
                "reasons": reasons,
                "suggested_fix": fix,
                "osm": self._format_osm_summary(obj),
                "wikidata": None
            })
            return findings

        if not wd_entity:
            return findings  # Wikidata could not be reached: no verdict

        if wd_entity["status"] == "missing":
            findings.append({
                "osm_type": otype,
                "osm_id": oid,
                "qid": raw_qid,
                "kind": "broken_osm_tag",
                "subkind": "missing_qid",
                "confidence": 1.0,
                "reasons": [f"Wikidata entity {raw_qid} does not exist or has been deleted"],
                "suggested_fix": {
                    "target": "osm",
                    "action": "remove_tag",
                    "tag": "wikidata",
                    "value": ""
                },
                "osm": self._format_osm_summary(obj),
                "wikidata": None
            })
            return findings

        if wd_entity["status"] == "redirect":
            target = wd_entity["redirect_target"]
            findings.append({
                "osm_type": otype,
                "osm_id": oid,
                "qid": raw_qid,
                "kind": "broken_osm_tag",
                "subkind": "redirected_qid",
                "confidence": 1.0,
                "reasons": [f"Wikidata entity {raw_qid} redirects to {target}"],
                "suggested_fix": {
                    "target": "osm",
                    "action": "replace_tag",
                    "tag": "wikidata",
                    "value": target
                },
                "osm": self._format_osm_summary(obj),
                "wikidata": self._format_wd_summary(wd_entity)
            })
            return findings

        p31_list = wd_entity.get("p31", [])

        # Check wrong_wikidata_key: Q5 human
        if "Q5" in p31_list:
            findings.append({
                "osm_type": otype,
                "osm_id": oid,
                "qid": raw_qid,
                "kind": "broken_osm_tag",
                "subkind": "wrong_wikidata_key",
                "confidence": 0.98,
                "reasons": ["Entity is a human (Q5); physical object should link via name:etymology:wikidata, subject:wikidata or buried:wikidata"],
                "suggested_fix": self._migrate_fix(self._human_key(obj), raw_qid),
                "osm": self._format_osm_summary(obj),
                "wikidata": self._format_wd_summary(wd_entity)
            })
            return findings

        # Check wrong_wikidata_key: Brand / retail chain tagged on branch POI
        # A physical class next to a business class (e.g. hospital + enterprise) means the place itself
        is_brand_class = (
            any(c in BRAND_OPERATOR_CLASSES for c in p31_list)
            and not any(c in P31_ONTOLOGY for c in p31_list)
        )
        nsi_key = None if any(c in P31_ONTOLOGY for c in p31_list) else load_nsi().key_for(raw_qid, obj["tags"])
        if is_brand_class or nsi_key:
            company_key = nsi_key or self._company_key(obj)
            findings.append({
                "osm_type": otype,
                "osm_id": oid,
                "qid": raw_qid,
                "kind": "broken_osm_tag",
                "subkind": "wrong_wikidata_key",
                "confidence": 0.95 if company_key else 0.60,
                "reasons": ["Entity is a brand/chain class; branch POI should use brand:wikidata or operator:wikidata"],
                "suggested_fix": self._migrate_fix(company_key, raw_qid) if company_key else self._review_fix(raw_qid),
                "osm": self._format_osm_summary(obj),
                "wikidata": self._format_wd_summary(wd_entity)
            })
            return findings

        # Check wrong_wikidata_key: Taxon Q16521
        if "Q16521" in p31_list:
            findings.append({
                "osm_type": otype,
                "osm_id": oid,
                "qid": raw_qid,
                "kind": "broken_osm_tag",
                "subkind": "wrong_wikidata_key",
                "confidence": 0.95,
                "reasons": ["Entity is a biological taxon (Q16521); use species:wikidata instead of wikidata"],
                "suggested_fix": self._migrate_fix("species:wikidata", raw_qid),
                "osm": self._format_osm_summary(obj),
                "wikidata": self._format_wd_summary(wd_entity)
            })
            return findings

        # Check non_entity_or_non_physical (disambiguation Q4167410, events, lists)
        if any(c in NON_MAPPABLE_P31 for c in p31_list):
            removable = any(c in NEVER_LINKABLE_P31 for c in p31_list)
            if not removable and obj["tags"].get("historic") == "battlefield":
                return findings  # a battlefield links to its battle
            findings.append({
                "osm_type": otype,
                "osm_id": oid,
                "qid": raw_qid,
                "kind": "broken_osm_tag",
                "subkind": "non_entity_or_non_physical",
                "confidence": 0.95 if removable else 0.60,
                "reasons": ["Entity is a non-physical class (disambiguation page, event, list, or category)"],
                "suggested_fix": {
                    "target": "osm",
                    "action": "remove_tag",
                    "tag": "wikidata",
                    "value": ""
                } if removable else self._review_fix(raw_qid),
                "osm": self._format_osm_summary(obj),
                "wikidata": self._format_wd_summary(wd_entity)
            })
            return findings

        # ---------------------------------------------------------
        # Category 2: Conflict (Multi-tag or ID mismatch)
        # ---------------------------------------------------------
        # Wikidata ID collision check: Does Wikidata already point to a different OSM ID?
        wd_target_osm_ids = wd_entity.get(target_prop.lower(), [])
        if wd_target_osm_ids:
            str_oid = str(oid)
            if str_oid in wd_target_osm_ids:
                # Already linked on Wikidata to this exact ID!
                # Nothing missing for this property
                pass
            else:
                # Wikidata points to a DIFFERENT ID!
                other_ids = [x for x in wd_target_osm_ids if x != str_oid]
                is_stale_upgrade = False
                # Old ID absent from the cache, which holds only tagged and named elements: a hint, not proof
                if other_ids and not any(f"{otype}{x}" in existing_osm_ids for x in other_ids):
                    is_stale_upgrade = True

                findings.append({
                    "osm_type": otype,
                    "osm_id": oid,
                    "qid": raw_qid,
                    "kind": "conflict",
                    "subkind": "stale_node_to_way_upgrade" if is_stale_upgrade else "active_id_conflict",
                    "confidence": 0.70,
                    "reasons": [
                        f"Wikidata {target_prop} already points to {otype}{','.join(other_ids)}"
                        + (" (element not found in the regional OSM extract)" if is_stale_upgrade else " (both exist in OSM)")
                    ],
                    "suggested_fix": {
                        "target": "wikidata",
                        "action": "review",
                        "property": target_prop,
                        "value": str_oid
                    },
                    "osm": self._format_osm_summary(obj),
                    "wikidata": self._format_wd_summary(wd_entity)
                })
                return findings

        # Multi-tag classification check
        if multi_info:
            bucket = multi_info["bucket"]
            if bucket == "split_linear_ways":
                # Benign OSM segmentation! Suppress P10689 to respect Wikidata Single-Value constraint
                # Omit from errors
                return findings
            elif bucket == "relation_with_members":
                # Benign: relation owns the backlink; suppress member ways/nodes
                if otype != 'r':
                    return findings
            elif bucket == "place_node_plus_boundary_rel":
                # Benign coexistence of place node and admin relation
                pass
            elif bucket == "duplicate_poi_representation":
                findings.append({
                    "osm_type": otype,
                    "osm_id": oid,
                    "qid": raw_qid,
                    "kind": "conflict",
                    "subkind": "duplicate_poi_representation",
                    "confidence": 0.65,
                    "reasons": [f"QID is shared between a node and way representation within 150m (canonical: {multi_info.get('canonical_osm')})"],
                    "suggested_fix": self._review_fix(raw_qid),
                    "osm": self._format_osm_summary(obj),
                    "wikidata": self._format_wd_summary(wd_entity)
                })
                return findings
            elif str(oid) in wd_target_osm_ids or multi_info.get("canonical_osm") == f"{otype}{oid}":
                # The rightful owner of a shared QID keeps its tag
                pass
            elif bucket == "shared_qid":
                findings.append({
                    "osm_type": otype,
                    "osm_id": oid,
                    "qid": raw_qid,
                    "kind": "conflict",
                    "subkind": "shared_qid",
                    "confidence": 0.60,
                    "reasons": [f"QID is shared by {multi_info['count']} OSM objects; check which one the Wikidata item describes"],
                    "suggested_fix": self._review_fix(raw_qid),
                    "osm": self._format_osm_summary(obj),
                    "wikidata": self._format_wd_summary(wd_entity)
                })
                return findings
            elif bucket == "parent_admin_pollution":
                findings.append({
                    "osm_type": otype,
                    "osm_id": oid,
                    "qid": raw_qid,
                    "kind": "conflict",
                    "subkind": "parent_admin_pollution",
                    "confidence": 0.85,
                    "reasons": [f"QID is shared by {multi_info['count']} separate, distant OSM objects (likely a parent governorate/region QID mis-tagged on child features)"],
                    "suggested_fix": self._review_fix(raw_qid),
                    "osm": self._format_osm_summary(obj),
                    "wikidata": self._format_wd_summary(wd_entity)
                })
                return findings

        # ---------------------------------------------------------
        # Category 3: Missing Backlink (Fix is on Wikidata)
        # ---------------------------------------------------------
        # If Wikidata does NOT have target_prop pointing to this OSM object:
        if str(oid) not in wd_target_osm_ids:
            score, reasons, dist_m = self._compute_confidence(obj, wd_entity, multi_info)
            subkind = "high_confidence" if score >= 0.85 else ("medium_confidence" if score >= 0.60 else "low_confidence")

            findings.append({
                "osm_type": otype,
                "osm_id": oid,
                "qid": raw_qid,
                "kind": "missing_backlink",
                "subkind": subkind,
                "confidence": round(score, 2),
                "reasons": reasons,
                "suggested_fix": {
                    "target": "wikidata",
                    "action": "add_claim",
                    "property": target_prop,
                    "value": str(oid)
                },
                "osm": self._format_osm_summary(obj),
                "wikidata": self._format_wd_summary(wd_entity, dist_m)
            })

        # ---------------------------------------------------------
        # Category 4: Review Gap (Opt-in informational)
        # ---------------------------------------------------------
        # Wikidata lacks coordinates P625 or lacks Arabic label
        has_wd_coords = (wd_entity.get("lat") is not None and wd_entity.get("lon") is not None)
        has_wd_ar_label = bool(wd_entity.get("labels", {}).get("ar"))
        has_osm_coords = (obj["lat"] != 0.0 and obj["lon"] != 0.0)
        has_osm_ar_name = bool(obj["name_ar"] or (obj["name"] and normalize_arabic(obj["name"])))

        gap_reasons = []
        if not has_wd_coords and has_osm_coords:
            gap_reasons.append("Wikidata lacks coordinate location (P625)")
        if not has_wd_ar_label and has_osm_ar_name:
            gap_reasons.append("Wikidata lacks Arabic label (name_ar)")

        if gap_reasons:
            findings.append({
                "osm_type": otype,
                "osm_id": oid,
                "qid": raw_qid,
                "kind": "review_gap",
                "subkind": "missing_coords" if not has_wd_coords else "missing_ar_label",
                "confidence": 0.50,
                "reasons": gap_reasons,
                "suggested_fix": None, # Never auto-copy coordinates/names across license boundary!
                "osm": self._format_osm_summary(obj),
                "wikidata": self._format_wd_summary(wd_entity)
            })

        return findings

    def _compute_confidence(
        self,
        osm_obj: Dict[str, Any],
        wd_entity: Dict[str, Any],
        multi_info: Optional[Dict[str, Any]]
    ) -> Tuple[float, List[str], Optional[int]]:
        """
        Calculates confidence score (0.00 .. 1.00) based on name match, proximity, and ontology.
        """
        score = 0.0
        reasons = []
        dist_m = None

        wd_labels = wd_entity.get("labels", {})
        wd_ar = wd_labels.get("ar", "")
        wd_en = wd_labels.get("en", "")

        osm_ar = osm_obj.get("name_ar") or osm_obj.get("name") or ""
        osm_en = osm_obj.get("name_en") or ""

        # 1. Name match (up to 0.45)
        name_sim = match_names_composite(osm_ar, osm_en, wd_ar, wd_en)
        if name_sim >= 0.95:
            score += 0.45
            reasons.append("Exact name match (including Arabic/English or serial normalization)")
        elif name_sim >= 0.80:
            score += 0.38
            reasons.append(f"Strong name match ({int(name_sim*100)}% similarity)")
        elif name_sim >= 0.60:
            score += 0.25
            reasons.append(f"Moderate name match ({int(name_sim*100)}% similarity)")
        elif name_sim > 0.0:
            score += 0.10
            reasons.append("Partial name/consonant overlap")

        # 2. Coordinate proximity (up to 0.35)
        olat = osm_obj.get("lat", 0.0)
        olon = osm_obj.get("lon", 0.0)
        wlat = wd_entity.get("lat")
        wlon = wd_entity.get("lon")

        if olat != 0.0 and olon != 0.0 and wlat is not None and wlon is not None:
            dist_m = haversine_distance_m(olat, olon, wlat, wlon)
            if dist_m < 50:
                score += 0.35
                reasons.append(f"Immediate proximity ({dist_m}m)")
            elif dist_m < 150:
                score += 0.28
                reasons.append(f"Close proximity ({dist_m}m)")
            elif dist_m < 500:
                score += 0.18
                reasons.append(f"Nearby proximity ({dist_m}m)")
            elif dist_m < 2000:
                score += 0.10
                reasons.append(f"Area proximity ({dist_m}m)")
            elif dist_m > 5000:
                score -= 0.30
                reasons.append(f"Proximity penalty: coordinates differ by {dist_m//1000}km")
        else:
            # Rescale slightly when coordinates are absent on relation or Wikidata
            score += 0.15
            reasons.append("Coordinates absent on one side (evaluation based on name & ontology)")

        # 3. Ontology & 1-to-1 Exclusivity (up to 0.20)
        if not multi_info:
            score += 0.10
            reasons.append("1-to-1 unique tag match in OSM")

        p31_list = wd_entity.get("p31", [])
        if any(c in P31_ONTOLOGY for c in p31_list):
            score += 0.10
            reasons.append("Class matches recognized GCC ontology")

        return min(max(round(score, 2), 0.0), 1.0), reasons, dist_m

    @staticmethod
    def _human_key(obj: Dict[str, Any]) -> str:
        """The key that links this element to a person: who lies there, who it shows, or who it is named after."""
        tags = obj["tags"]
        if tags.get("historic") == "tomb" or tags.get("cemetery") == "grave" or "tomb" in tags:
            return "buried:wikidata"
        if tags.get("historic") in {"memorial", "monument"} or tags.get("tourism") == "artwork":
            return "subject:wikidata"
        return "name:etymology:wikidata"

    @staticmethod
    def _company_key(obj: Dict[str, Any]) -> Optional[str]:
        """The key that links this element to a company, or None when a person has to decide."""
        for key, table in (("brand:wikidata", BRAND_TAGS), ("operator:wikidata", OPERATOR_TAGS)):
            if obj["main_key"] in table:
                values = table[obj["main_key"]]
                if values is None or obj["main_val"] in values:
                    return key
        return None

    @staticmethod
    def _migrate_fix(to_tag: str, qid: str) -> Dict[str, Any]:
        return {"target": "osm", "action": "migrate_tag", "from_tag": "wikidata", "to_tag": to_tag, "value": qid}

    @staticmethod
    def _review_fix(qid: str) -> Dict[str, Any]:
        """No edit is proposed. The UI offers its repair button for target "osm", so the target must differ."""
        return {"target": "review", "action": "review", "tag": "wikidata", "value": qid}

    def _format_osm_summary(self, obj: Dict[str, Any]) -> Dict[str, Any]:
        return {
            "type": obj["osm_type"],
            "id": obj["osm_id"],
            "name": obj["name"],
            "name_ar": obj["name_ar"],
            "name_en": obj["name_en"],
            "lat": obj["lat"],
            "lon": obj["lon"],
            "main_key": obj["main_key"],
            "main_val": obj["main_val"]
        }

    def _format_wd_summary(self, ent: Dict[str, Any], dist_m: Optional[int] = None) -> Dict[str, Any]:
        labels = ent.get("labels", {})
        descs = ent.get("descriptions", {})
        p31 = ent.get("p31", [])
        p31_names = []
        for q in p31:
            if q in P31_ONTOLOGY:
                p31_names.append(f"{P31_ONTOLOGY[q]['name_ar']} / {P31_ONTOLOGY[q]['name_en']}")
            else:
                p31_names.append(q)

        return {
            "qid": ent.get("qid"),
            "name_ar": labels.get("ar", ""),
            "name_en": labels.get("en", ""),
            "desc_ar": descs.get("ar", ""),
            "desc_en": descs.get("en", ""),
            "p31": p31,
            "p31_labels": p31_names,
            "lat": ent.get("lat"),
            "lon": ent.get("lon"),
            "dist_m": dist_m
        }

def run_reverse_analysis(
    country_code: str,
    force_refresh_wikidata: bool = False,
    rejections: FrozenSet[Rejection] = frozenset(),
    suggested_refs: Set[str] = frozenset(),
) -> Dict[str, Any]:
    """
    Executes reverse analysis for a specific country and writes data/reverse_<cc>.json.
    `rejections` are findings that mappers marked as wrong; `suggested_refs` are the elements the forward
    pass suggests for an item.
    """
    country_code = country_code.lower()
    c_upper = country_code.upper()
    if c_upper not in GCC_COUNTRIES:
        raise ValueError(f"Unknown GCC country code: {c_upper}")

    osm_conn = sqlite3.connect(OSM_CACHE_DB)
    wd_conn = sqlite3.connect(WIKIDATA_CACHE_DB)

    analyzer = ReverseAnalyzer(osm_conn, wd_conn)

    print(f"  [Reverse QA] Loading linked OSM objects for {c_upper}...")
    objects = analyzer.load_country_linked_objects(c_upper)
    print(f"  [Reverse QA] Found {len(objects):,} linked OSM objects in {c_upper}.")

    # Gather QIDs to fetch from Wikidata
    qids_to_fetch = [
        normalize_malformed_qid(o["qid"]) or o["qid"]
        for o in objects
        if o["qid"]
    ]
    wd_entities = fetch_tagged_qids_batch(
        qids_to_fetch, wd_conn, force_refresh=force_refresh_wikidata
    )

    # Multi-tag analysis
    multi_info = analyzer.preclassify_multi_tagged(objects)

    # Set of existing OSM IDs in dataset (for stale upgrade detection)
    existing_osm_ids = analyzer.existing_osm_ids(objects, wd_entities)

    items = []
    counts = {
        "total_tagged": len(objects),
        "missing_backlink": 0,
        "missing_backlink_high": 0,
        "missing_backlink_medium": 0,
        "missing_backlink_low": 0,
        "broken_osm_tag": 0,
        "conflict": 0,
        "review_gap": 0,
        "missing_tags": 0,
        "no_item": 0,
        "brand_tags": 0,
        "place_issue": 0,
        "unverified": 0  # no Wikidata answer, so no verdict; validate_data blocks a large share
    }

    def rejected(f):
        fix = describe_fix(f["suggested_fix"])
        return (f"{f['osm_type']}{f['osm_id']}", f["qid"], f["kind"], fix) in rejections

    distrusted = set()
    forward_items = analyzer.forward_items()
    for obj in objects:
        raw_q = obj["qid"]
        norm_q = normalize_malformed_qid(raw_q) or raw_q
        ent = wd_entities.get(norm_q) or wd_entities.get(raw_q)
        m_info = multi_info.get(norm_q)
        if not ent and RE_CANONICAL_QID.match(raw_q):
            counts["unverified"] += 1

        obj_findings = analyzer.audit_object(obj, ent, m_info, existing_osm_ids)
        if any(f["kind"] in ("broken_osm_tag", "conflict") for f in obj_findings):
            distrusted.add(f"{obj['osm_type']}{obj['osm_id']}")
        # Names are only compared over a link nothing speaks against
        if ent and not m_info and raw_q in forward_items and not any(
                f["kind"] in ("broken_osm_tag", "conflict") or f["subkind"] == "low_confidence" for f in obj_findings):
            gap = missing_tags_finding(
                obj, forward_items[raw_q], analyzer._format_osm_summary(obj), analyzer._format_wd_summary(ent))
            if gap:
                obj_findings.append(gap)
        for f in obj_findings:
            if rejected(f):
                continue
            kind = f["kind"]
            if kind == "missing_backlink":
                counts["missing_backlink"] += 1
                if f["subkind"] == "high_confidence":
                    counts["missing_backlink_high"] += 1
                elif f["subkind"] == "medium_confidence":
                    counts["missing_backlink_medium"] += 1
                elif f["subkind"] == "low_confidence":
                    counts["missing_backlink_low"] += 1
            elif kind == "broken_osm_tag":
                counts["broken_osm_tag"] += 1
            elif kind == "conflict":
                counts["conflict"] += 1
            elif kind == "review_gap":
                counts["review_gap"] += 1
            elif kind == "missing_tags":
                counts["missing_tags"] += 1
            items.append(f)

    for kind, findings in (
        ("no_item", analyzer.find_places_without_item(c_upper, forward_items, suggested_refs)),
        ("brand_tags", analyzer.find_brand_tags(c_upper)),
        ("place_issue", analyzer.find_place_issues(c_upper, objects, wd_entities, distrusted)),
    ):
        findings = [f for f in findings if not rejected(f)]
        counts[kind] = len(findings)
        items.extend(findings)

    osm_conn.close()
    wd_conn.close()

    result = {
        "country": c_upper,
        "country_name_en": GCC_COUNTRIES[c_upper]["name_en"],
        "country_name_ar": GCC_COUNTRIES[c_upper]["name_ar"],
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "counts": counts,
        "items": items
    }

    # Write out data/reverse_<cc>.json atomically
    out_file = os.path.join(DATA_DIR, f"reverse_{country_code}.json")
    write_dataset(out_file, result)

    file_size_kb = os.path.getsize(out_file) / 1024
    print(f"  [Reverse QA] Wrote {out_file} ({file_size_kb:.1f} KB | {counts['missing_backlink_high']:,} high back-links, {counts['broken_osm_tag']:,} broken tags, {counts['conflict']:,} conflicts).")

    return result
