"""
Wikidata SPARQL Fetcher for GCC Countries.
Retrieves coordinate-bearing items with Arabic/English labels, descriptions,
P31 classes, Wikipedia links, and Commons images. Includes SQLite caching.
"""

import os
import re
import json
import time
import sqlite3
import requests
from typing import Dict, List, Any, Optional
from pipeline.config import GCC_COUNTRIES, BASE_DIR, classify_p31, P31_ONTOLOGY
from pipeline.physicality_filter import NON_MAPPABLE_P31

_RE_HTTP_WIKIMEDIA = re.compile(r"^http://(commons|upload)\.wikimedia\.org/", re.IGNORECASE)


def https_wikimedia(url: str) -> str:
    """WDQS returns P18 images as http://commons.wikimedia.org/...; the site's CSP
    (img-src) only allows https Wikimedia hosts, so store the https form."""
    return _RE_HTTP_WIKIMEDIA.sub(lambda m: f"https://{m.group(1).lower()}.wikimedia.org/", url or "")

CACHE_DB = os.path.join(BASE_DIR, "pipeline", "wikidata_cache.db")
WIKIDATA_SPARQL_URL = "https://query.wikidata.org/sparql"
USER_AGENT = "OSMxWikidataLinker/1.0 (https://github.com/abdullah201x; GCC Mapping Project)"

# Saudi mosques exceed what one query returns in time, so they are split by the last digit of the QID.
# Unlike LIMIT/OFFSET without ORDER BY, the parts never overlap or miss items (and sorting times out).
QID_DIGIT_GROUPS = ("01", "23", "45", "67", "89")


# 2026-12-25 15:25:46 UTC: rows cached before this lack border places and some Saudi mosques (#41).
# They are only a fallback for when a fresh query fails.
CACHE_COMPLETE_SINCE = 1798212346


def _qid_order(item: Dict[str, Any]) -> int:
    digits = item["qid"][1:]
    return int(digits) if digits.isdigit() else 0


def init_cache_db():
    conn = sqlite3.connect(CACHE_DB)
    cursor = conn.cursor()
    # Caches made before 2026-12-25 were keyed by QID alone, so an item in two countries kept only
    # the last one written. Set such a table aside and copy its rows into the new one below.
    key = [r[1] for r in cursor.execute("PRAGMA table_info(wikidata_cache)") if r[5]]
    migrate = key == ["qid"]
    if migrate:
        for col in ("website", "dissolved", "twitter", "instagram", "facebook"):
            try:
                cursor.execute(f"ALTER TABLE wikidata_cache ADD COLUMN {col} TEXT")
            except sqlite3.OperationalError:
                pass
        for idx in ("idx_wd_country", "idx_wd_lat_lon", "idx_wd_cat"):
            cursor.execute(f"DROP INDEX IF EXISTS {idx}")
        cursor.execute("ALTER TABLE wikidata_cache RENAME TO wikidata_cache_old")
    cursor.execute("""
    CREATE TABLE IF NOT EXISTS wikidata_cache (
        qid TEXT NOT NULL,
        country_code TEXT NOT NULL,
        lat REAL NOT NULL,
        lon REAL NOT NULL,
        cat_id INTEGER NOT NULL,
        p31_qid TEXT,
        p31_label TEXT,
        name_ar TEXT,
        name_en TEXT,
        desc_ar TEXT,
        desc_en TEXT,
        wikipedia_ar TEXT,
        wikipedia_en TEXT,
        image_url TEXT,
        osm_id TEXT,
        website TEXT,
        dissolved TEXT,
        twitter TEXT,
        instagram TEXT,
        facebook TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (country_code, qid)
    )
    """)
    if migrate:
        cols = """qid, country_code, lat, lon, cat_id, p31_qid, p31_label, name_ar, name_en, desc_ar, desc_en,
                  wikipedia_ar, wikipedia_en, image_url, osm_id, website, dissolved, twitter, instagram,
                  facebook, updated_at"""
        cursor.execute(f"INSERT INTO wikidata_cache ({cols}) SELECT {cols} FROM wikidata_cache_old")
        cursor.execute("DROP TABLE wikidata_cache_old")
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_wd_country ON wikidata_cache(country_code)")
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_wd_lat_lon ON wikidata_cache(lat, lon)")
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_wd_cat ON wikidata_cache(cat_id)")
    conn.commit()
    conn.close()

def parse_point_coords(coords_str: str) -> Optional[tuple]:
    """
    Parses 'Point(50.55 26.05)' -> (lat=26.05, lon=50.55)
    Note: WKT Point format is 'Point(lon lat)'
    """
    m = re.search(r'Point\(\s*([-\d.]+)\s+([-\d.]+)\s*\)', coords_str)
    if m:
        lon = float(m.group(1))
        lat = float(m.group(2))
        return lat, lon
    return None

# "جامع" / "مسجد" / "مصلى" as whole words only: a plain substring test also matches "جامعة" (university)
RE_MOSQUE_NAME = re.compile(r'(?<![\u0600-\u06FF])(ال)?(جامع|مسجد|مصلى)(?![\u0600-\u06FF])')
RE_MOSQUE_NAME_EN = re.compile(r'\b(mosque|masjid)\b', re.IGNORECASE)

def pick_p31(p31_qids) -> str:
    """The class that describes an item best, whatever order WDQS returned them in.

    A class we know wins. An event class comes before an unknown one, because the unknown class of
    an event is usually an event too ("Grand Mosque seizure"). Ties go to the lowest QID number."""
    def rank(q: str) -> tuple:
        group = 0 if q in P31_ONTOLOGY else 1 if q in NON_MAPPABLE_P31 else 2
        return group, int(q[1:]) if q[1:].isdigit() else 0, q
    return min((q for q in p31_qids if q), key=rank, default="")


def classify_item(name_ar: str, name_en: str, p31_qid: str, p31_label: str) -> tuple:
    """Returns (cat_id, p31_qid, p31_label), promoting items named like mosques to the worship category.

    Events keep their class, so the physicality filter can still drop "Grand Mosque seizure"."""
    if p31_qid not in NON_MAPPABLE_P31 and (
        RE_MOSQUE_NAME.search(name_ar or "") or RE_MOSQUE_NAME.search(name_en or "") or RE_MOSQUE_NAME_EN.search(name_en or "")
    ):
        return 6, "Q32815", "مسجد / جامع"
    if not p31_label and p31_qid in P31_ONTOLOGY:
        p31_label = P31_ONTOLOGY[p31_qid].get("name_ar") or P31_ONTOLOGY[p31_qid].get("name_en") or p31_qid
    return classify_p31(p31_qid), p31_qid, p31_label

def fetch_sparql(query: str, max_retries: int = 5, timeout: int = 90) -> Optional[List[Dict[str, Any]]]:
    """Executes a SPARQL query with retries and exponential backoff. Returns None if every attempt failed."""
    headers = {
        "User-Agent": USER_AGENT,
        "Accept": "application/sparql-results+json"
    }
    for attempt in range(max_retries):
        try:
            r = requests.get(
                WIKIDATA_SPARQL_URL,
                params={"query": query, "format": "json"},
                headers=headers,
                timeout=timeout
            )
            if r.status_code == 200:
                data = r.json()
                return data.get("results", {}).get("bindings", [])
            elif r.status_code in (429, 503, 504):
                # When WDQS rate-limiting is active (e.g. 1 req/min during platform outages),
                # backoff must wait >= 65s per attempt to clear the throttle window.
                retry_header = r.headers.get("Retry-After")
                if retry_header and retry_header.isdigit():
                    wait = max(int(retry_header), 65)
                else:
                    wait = 65 + (attempt * 20)
                print(f"  [Wikidata] Rate limited / Busy (HTTP {r.status_code}). Waiting {wait}s for rate-limit window...")
                time.sleep(wait)
            else:
                print(f"  [Wikidata Error] HTTP {r.status_code}: {r.text[:200]}")
                time.sleep(5)
        except requests.exceptions.RequestException as e:
            wait = 15 * (attempt + 1)
            print(f"  [Wikidata Request Exception] {e}. Retrying in {wait}s...")
            time.sleep(wait)
    return None

def fetch_country_wikidata(country_code: str, force_refresh: bool = False, allow_incomplete: bool = False) -> List[Dict[str, Any]]:
    """
    Fetches all coordinate-bearing Wikidata items for a GCC country.
    Uses SQLite local cache if available and complete (allow_incomplete: also rows from before #41).
    """
    init_cache_db()
    country_code = country_code.upper()
    if country_code not in GCC_COUNTRIES:
        raise ValueError(f"Unknown GCC country: {country_code}")

    c_info = GCC_COUNTRIES[country_code]
    c_qid = c_info["qid"]

    # Check cache
    conn = sqlite3.connect(CACHE_DB)
    cursor = conn.cursor()
    cursor.execute("SELECT COUNT(*), MIN(updated_at) FROM wikidata_cache WHERE country_code = ?", (country_code,))
    count, cached_at = cursor.fetchone()

    now = int(time.time())
    # If we have cached items and not forcing refresh, return from cache
    if count > 0 and not force_refresh and (allow_incomplete or cached_at >= CACHE_COMPLETE_SINCE):
        print(f"  [Wikidata] Loading {count} items for {country_code} from local cache...")
        cursor.execute("""
        SELECT qid, country_code, lat, lon, cat_id, p31_qid, p31_label,
               name_ar, name_en, desc_ar, desc_en, wikipedia_ar, wikipedia_en,
               image_url, osm_id, website, dissolved, twitter, instagram, facebook
        FROM wikidata_cache WHERE country_code = ?
        """, (country_code,))
        items = []
        for row in cursor.fetchall():
            cat_id, p31_qid, p31_lbl = classify_item(row[7] or "", row[8] or "", row[5] or "", row[6] or "")
            items.append({
                "qid": row[0],
                "country": row[1],
                "lat": row[2],
                "lon": row[3],
                "cat": cat_id,
                "p31": p31_qid,
                "p31_label": p31_lbl,
                "name_ar": row[7] or "",
                "name_en": row[8] or "",
                "desc_ar": row[9] or "",
                "desc_en": row[10] or "",
                "wikipedia_ar": row[11] or "",
                "wikipedia_en": row[12] or "",
                "image": https_wikimedia(row[13] or ""),
                "osm_id": row[14] or "",
                "website": row[15] or "" if len(row) > 15 else "",
                "dissolved": row[16] or "" if len(row) > 16 else "",
                "twitter": row[17] or "" if len(row) > 17 else "",
                "instagram": row[18] or "" if len(row) > 18 else "",
                "facebook": row[19] or "" if len(row) > 19 else "",
            })
        conn.close()
        return sorted(items, key=_qid_order)

    print(f"  [Wikidata] Fetching live items for {c_info['name_en']} ({c_qid}) via SPARQL...")

    # SPARQL queries
    # For Saudi Arabia (SA), we split non-mosques and mosques to avoid SPARQL timeout
    queries = []
    if country_code == "SA":
        # Query 1: All non-mosque POIs in SA (~16,000 items - archaeology, places, hospitals, peaks, etc.)
        queries.append(f"""
        SELECT ?item ?itemLabel ?itemLabel_ar ?itemLabel_en ?coords ?p31 ?desc_ar ?desc_en ?wiki_ar ?wiki_en ?image ?osmId ?website ?dissolved ?twitter ?instagram ?facebook WHERE {{
          ?item wdt:P17 wd:{c_qid} ;
                wdt:P625 ?coords .
          MINUS {{ ?item wdt:P31 wd:Q32815 . }}
          OPTIONAL {{ ?item wdt:P31 ?p31 . }}
          OPTIONAL {{ ?item rdfs:label ?itemLabel_ar . FILTER(LANG(?itemLabel_ar) = "ar") }}
          OPTIONAL {{ ?item rdfs:label ?itemLabel_en . FILTER(LANG(?itemLabel_en) = "en") }}
          OPTIONAL {{ ?item rdfs:label ?itemLabel . FILTER(LANG(?itemLabel) IN ("ar", "en")) }}
          OPTIONAL {{ ?item schema:description ?desc_ar . FILTER(LANG(?desc_ar) = "ar") }}
          OPTIONAL {{ ?item schema:description ?desc_en . FILTER(LANG(?desc_en) = "en") }}
          OPTIONAL {{ ?wiki_ar schema:about ?item ; schema:isPartOf <https://ar.wikipedia.org/> . }}
          OPTIONAL {{ ?wiki_en schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> . }}
          OPTIONAL {{ ?item wdt:P18 ?image . }}
          OPTIONAL {{ ?item wdt:P11693 ?osmId . }}
          OPTIONAL {{ ?item wdt:P856 ?website . }}
          OPTIONAL {{ ?item wdt:P576 ?dissolved . }}
          OPTIONAL {{ ?item wdt:P2002 ?twitter . }}
          OPTIONAL {{ ?item wdt:P2003 ?instagram . }}
          OPTIONAL {{ ?item wdt:P2013 ?facebook . }}
        }}
        """)
        # Then every mosque in SA, one part per group of last digits
        for digits in QID_DIGIT_GROUPS:
            digit_filter = " || ".join(f'STRENDS(STR(?item), "{d}")' for d in digits)
            queries.append(f"""
            SELECT ?item ?itemLabel_ar ?itemLabel_en ?coords (wd:Q32815 AS ?p31) WHERE {{
              ?item wdt:P17 wd:{c_qid} ;
                    wdt:P625 ?coords ;
                    wdt:P31 wd:Q32815 .
              FILTER({digit_filter})
              OPTIONAL {{ ?item rdfs:label ?itemLabel_ar . FILTER(LANG(?itemLabel_ar) = "ar") }}
              OPTIONAL {{ ?item rdfs:label ?itemLabel_en . FILTER(LANG(?itemLabel_en) = "en") }}
            }}
            """)
    else:
        # Standard single query for other GCC countries (< 5,000 items each)
        queries.append(f"""
        SELECT ?item ?itemLabel ?itemLabel_ar ?itemLabel_en ?coords ?p31 ?desc_ar ?desc_en ?wiki_ar ?wiki_en ?image ?osmId ?website ?dissolved ?twitter ?instagram ?facebook WHERE {{
          ?item wdt:P17 wd:{c_qid} ;
                wdt:P625 ?coords .
          OPTIONAL {{ ?item wdt:P31 ?p31 . }}
          OPTIONAL {{ ?item rdfs:label ?itemLabel_ar . FILTER(LANG(?itemLabel_ar) = "ar") }}
          OPTIONAL {{ ?item rdfs:label ?itemLabel_en . FILTER(LANG(?itemLabel_en) = "en") }}
          OPTIONAL {{ ?item rdfs:label ?itemLabel . FILTER(LANG(?itemLabel) IN ("ar", "en")) }}
          OPTIONAL {{ ?item schema:description ?desc_ar . FILTER(LANG(?desc_ar) = "ar") }}
          OPTIONAL {{ ?item schema:description ?desc_en . FILTER(LANG(?desc_en) = "en") }}
          OPTIONAL {{ ?wiki_ar schema:about ?item ; schema:isPartOf <https://ar.wikipedia.org/> . }}
          OPTIONAL {{ ?wiki_en schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> . }}
          OPTIONAL {{ ?item wdt:P18 ?image . }}
          OPTIONAL {{ ?item wdt:P11693 ?osmId . }}
          OPTIONAL {{ ?item wdt:P856 ?website . }}
          OPTIONAL {{ ?item wdt:P576 ?dissolved . }}
          OPTIONAL {{ ?item wdt:P2002 ?twitter . }}
          OPTIONAL {{ ?item wdt:P2003 ?instagram . }}
          OPTIONAL {{ ?item wdt:P2013 ?facebook . }}
        }}
        """)

    all_bindings = []
    for idx, q in enumerate(queries):
        print(f"    Executing SPARQL query {idx+1}/{len(queries)}...")
        bindings = fetch_sparql(q)
        if bindings is None:
            # Never replace a good cache with a partial/empty result set
            conn.close()
            if count > 0:
                print(f"  [Wikidata] SPARQL query {idx+1} failed; keeping the {count} cached items for {country_code}.")
                return fetch_country_wikidata(country_code, allow_incomplete=True)
            raise RuntimeError(f"Wikidata SPARQL query {idx+1} failed for {country_code} and no cache is available.")
        all_bindings.extend(bindings)
        # Polite pause between WDQS queries to avoid triggering per-client 429 rate limits
        time.sleep(5)

    print(f"  [Wikidata] Received {len(all_bindings)} records for {country_code}.")

    # Deduplicate & parse. An item has one row per combination of its values, in no fixed order;
    # sorting makes the first coordinates, image etc. the same ones every day.
    all_bindings.sort(key=lambda b: json.dumps(b, sort_keys=True))
    seen_qids = {}
    p31_by_qid: Dict[str, set] = {}
    for b in all_bindings:
        item_uri = b.get("item", {}).get("value", "")
        qid = item_uri.split("/")[-1]
        if not qid or not qid.startswith("Q"):
            continue

        coords_str = b.get("coords", {}).get("value", "")
        pt = parse_point_coords(coords_str)
        if not pt:
            continue
        lat, lon = pt

        p31_uri = b.get("p31", {}).get("value", "")
        p31_qid = p31_uri.split("/")[-1] if p31_uri else ""
        p31_by_qid.setdefault(qid, set()).add(p31_qid)

        # Labels
        name_ar = b.get("itemLabel_ar", {}).get("value", "")
        name_en = b.get("itemLabel_en", {}).get("value", "")
        fallback_label = b.get("itemLabel", {}).get("value", "")

        if not name_ar and fallback_label and not fallback_label.startswith("Q"):
            if re.search(r'[\u0600-\u06FF]', fallback_label):
                name_ar = fallback_label
            else:
                name_en = fallback_label

        desc_ar = b.get("desc_ar", {}).get("value", "")
        desc_en = b.get("desc_en", {}).get("value", "")
        wiki_ar = b.get("wiki_ar", {}).get("value", "")
        wiki_en = b.get("wiki_en", {}).get("value", "")
        image_url = https_wikimedia(b.get("image", {}).get("value", ""))
        osm_id = "n" + b["osmId"]["value"] if "osmId" in b else ""  # P11693 is the node id

        # NSI Attributes: website, dissolution date, social channels
        website = b.get("website", {}).get("value", "")
        dissolved_raw = b.get("dissolved", {}).get("value", "")
        dissolved_year = ""
        if dissolved_raw:
            m_year = re.search(r'(\d{4})', dissolved_raw)
            dissolved_year = m_year.group(1) if m_year else ""

        twitter = b.get("twitter", {}).get("value", "")
        instagram = b.get("instagram", {}).get("value", "")
        facebook = b.get("facebook", {}).get("value", "")

        item_obj = {
            "qid": qid,
            "country": country_code,
            "lat": round(lat, 6),
            "lon": round(lon, 6),
            "name_ar": name_ar,
            "name_en": name_en,
            "desc_ar": desc_ar,
            "desc_en": desc_en,
            "wikipedia_ar": wiki_ar,
            "wikipedia_en": wiki_en,
            "image": image_url,
            "osm_id": osm_id,
            "website": website,
            "dissolved": dissolved_year,
            "twitter": twitter,
            "instagram": instagram,
            "facebook": facebook,
        }

        # Keep or merge with existing
        if qid not in seen_qids:
            seen_qids[qid] = item_obj
        else:
            # Merge missing fields
            curr = seen_qids[qid]
            for k in ("name_ar", "name_en", "desc_ar", "desc_en", "wikipedia_ar", "wikipedia_en", "image", "osm_id", "website", "dissolved", "twitter", "instagram", "facebook"):
                if not curr.get(k) and item_obj.get(k):
                    curr[k] = item_obj[k]

    # Intelligent Mosque / Category detection, once all classes and names of an item are known
    for qid, item in seen_qids.items():
        item["cat"], item["p31"], item["p31_label"] = classify_item(
            item["name_ar"], item["name_en"], pick_p31(p31_by_qid[qid]), "")

    # Save to SQLite cache
    cursor.execute("DELETE FROM wikidata_cache WHERE country_code = ?", (country_code,))
    insert_records = [
        (
            v["qid"], v["country"], v["lat"], v["lon"], v["cat"],
            v["p31"], v["p31_label"], v["name_ar"], v["name_en"],
            v["desc_ar"], v["desc_en"], v["wikipedia_ar"], v["wikipedia_en"],
            v["image"], v["osm_id"],
            v.get("website", ""), v.get("dissolved", ""),
            v.get("twitter", ""), v.get("instagram", ""), v.get("facebook", ""),
            now
        )
        for v in seen_qids.values()
    ]
    cursor.executemany("""
    INSERT OR REPLACE INTO wikidata_cache VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    """, insert_records)
    conn.commit()
    conn.close()

    print(f"  [Wikidata] Cached {len(seen_qids)} unique items for {country_code} in local SQLite.")
    # WDQS returns rows in no fixed order; sorting keeps the published files stable from day to day.
    return sorted(seen_qids.values(), key=_qid_order)


NO_COORDS_TABLE = "wikidata_no_coords"


def fetch_items_without_coords(country_code: str, force_refresh: bool = False) -> List[Dict[str, Any]]:
    """
    Items of the country that lack coordinates (P625), of a class in P31_ONTOLOGY.

    Same fields as fetch_country_wikidata(), with lat/lon None, plus near_lat, near_lon and near (label)
    of the region the item lies in (P131). An extra: a failed query falls back to the cache, then to [].
    """
    country_code = country_code.upper()
    conn = sqlite3.connect(CACHE_DB)
    try:
        conn.execute(f"CREATE TABLE IF NOT EXISTS {NO_COORDS_TABLE} (country_code TEXT PRIMARY KEY, items TEXT NOT NULL)")
        row = conn.execute(f"SELECT items FROM {NO_COORDS_TABLE} WHERE country_code = ?", (country_code,)).fetchone()
        cached = json.loads(row[0]) if row else []
        if row and not force_refresh:
            return cached

        classes = " ".join(f"wd:{q}" for q in sorted(P31_ONTOLOGY))
        bindings = fetch_sparql(f"""
        SELECT ?item ?p31 ?name_ar ?name_en ?wikipedia_ar ?wikipedia_en ?website ?image ?near ?near_ar ?near_en ?near_coords ?node ?way ?relation WHERE {{
          VALUES ?p31 {{ {classes} }}
          ?item wdt:P17 wd:{GCC_COUNTRIES[country_code]["qid"]} ; wdt:P31 ?p31 .
          MINUS {{ ?item wdt:P625 ?coords . }}
          MINUS {{ ?item wdt:P576 ?dissolved . }}
          OPTIONAL {{ ?item rdfs:label ?name_ar . FILTER(LANG(?name_ar) = "ar") }}
          OPTIONAL {{ ?item rdfs:label ?name_en . FILTER(LANG(?name_en) = "en") }}
          OPTIONAL {{ ?wikipedia_ar schema:about ?item ; schema:isPartOf <https://ar.wikipedia.org/> . }}
          OPTIONAL {{ ?wikipedia_en schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> . }}
          OPTIONAL {{ ?item wdt:P856 ?website . }}
          OPTIONAL {{ ?item wdt:P18 ?image . }}
          OPTIONAL {{ ?item wdt:P11693 ?node . }}
          OPTIONAL {{ ?item wdt:P10689 ?way . }}
          OPTIONAL {{ ?item wdt:P402 ?relation . }}
          OPTIONAL {{
            ?item wdt:P131 ?near . ?near wdt:P625 ?near_coords .
            OPTIONAL {{ ?near rdfs:label ?near_ar . FILTER(LANG(?near_ar) = "ar") }}
            OPTIONAL {{ ?near rdfs:label ?near_en . FILTER(LANG(?near_en) = "en") }}
          }}
        }}
        """)
        if bindings is None:
            print(f"  [Wikidata] Query for items without coordinates failed; keeping {len(cached)} cached for {country_code}.")
            return cached
        items = _parse_items_without_coords(country_code, bindings)
        with conn:
            conn.execute(f"INSERT OR REPLACE INTO {NO_COORDS_TABLE} VALUES (?, ?)",
                         (country_code, json.dumps(items, ensure_ascii=False)))
        print(f"  [Wikidata] {len(items)} items without coordinates for {country_code}.")
        return items
    finally:
        conn.close()


def _parse_items_without_coords(country_code: str, bindings: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    rows: Dict[str, List[Dict[str, str]]] = {}
    for b in sorted(bindings, key=lambda b: json.dumps(b, sort_keys=True)):
        row = {k: v["value"] for k, v in b.items()}
        rows.setdefault(row["item"].rsplit("/", 1)[-1], []).append(row)
    items = []
    for qid, group in rows.items():
        def first(key):
            return next((r[key] for r in group if r.get(key)), "")
        name_ar, name_en = first("name_ar"), first("name_en")
        cat, p31, p31_label = classify_item(name_ar, name_en, pick_p31({r["p31"].rsplit("/", 1)[-1] for r in group}), "")
        # Several regions (a village in a wilayat and a governorate) do not say which one is close
        regions = {r["near"]: r for r in group if r.get("near") and parse_point_coords(r.get("near_coords", ""))}
        region = next(iter(regions.values())) if len(regions) == 1 else {}
        osm_id = next((k[0] + first(k) for k in ("node", "way", "relation") if first(k)), "")
        near = parse_point_coords(region.get("near_coords", "")) or (None, None)
        items.append({
            "qid": qid, "country": country_code, "lat": None, "lon": None,
            "cat": cat, "p31": p31, "p31_label": p31_label, "name_ar": name_ar, "name_en": name_en,
            "desc_ar": "", "desc_en": "", "wikipedia_ar": first("wikipedia_ar"), "wikipedia_en": first("wikipedia_en"),
            "image": https_wikimedia(first("image")), "osm_id": osm_id, "website": first("website"), "dissolved": "",
            "twitter": "", "instagram": "", "facebook": "",
            "near_lat": near[0], "near_lon": near[1],
            "near_ar": region.get("near_ar", ""), "near_en": region.get("near_en", ""),
        })
    return sorted(items, key=_qid_order)
