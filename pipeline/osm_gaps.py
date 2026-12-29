"""
Two Reverse QA queues that extend links instead of repairing them.

missing_tags: a linked element lacks a name its Wikidata item has. The name is a hint to check: Wikidata's
              sources are not all free for OSM, so the app offers no edit that copies it.
no_item:      a notable OSM place without wikidata=* and without a similar item nearby. The app offers a
              search and a blank item: nothing from OSM (ODbL) may be copied to Wikidata (CC0).
"""

import re
from collections import defaultdict
from difflib import SequenceMatcher
from typing import Any, Callable, Dict, Iterable, List, Optional, Set, Tuple

from pipeline.arabic_normalizer import match_names_composite, normalize_arabic, string_similarity
from pipeline.link_evidence import name_keys
from pipeline.ml_matcher import lat_lon_distance_m
from pipeline.wikidata_fetcher import fetch_sparql, parse_point_coords

_RE_ARABIC = re.compile(r"[\u0600-\u06FF]")
_RE_LATIN = re.compile(r"[A-Za-z]")
# A label with a qualifier ("Sar (Bahrain)") or in scholarly transliteration ("Wādī Nesek") is not a name on a sign
_RE_PLAIN_AR = re.compile(r"^(?=.*[\u0600-\u06FF])[\u0600-\u06FF0-9 .\-]+$")
_RE_PLAIN_EN = re.compile(r"^[A-Za-z0-9 .,'&\-éèôç]+$")

# Only kinds that are usually notable enough for an item
NEW_ITEM_KINDS = (
    ("place", "city"), ("place", "town"), ("place", "village"), ("tourism", "museum"),
    ("amenity", "university"), ("historic", "castle"), ("historic", "fort"),
)
# Schools and single campus buildings are often tagged amenity=university
_RE_UNIVERSITY = re.compile(r"^(ال)?(جامعة|كلية|معهد|أكاديمية|اكاديمية)\b")
MIN_NAME_AGREEMENT = 0.8
MIN_EQUAL_LETTERS = 0.7  # one shared word ("Bahrain") is not agreement
SIMILAR_ITEM_M = 5_000
SIMILAR_ITEM_SIM = 0.6
SAME_NAME_M = 20_000
SAME_SPELLING = 0.8  # share of equal letters: "Zallaq" and "Zallak" are one place
GRID = 0.05


def _latin_key(text: str) -> str:
    return re.sub(r"[^a-z0-9]", "", text.lower())


def _equal_letters(a: str, b: str) -> float:
    """Highest share of equal letters between the two names in one script; 1 when no script is shared."""
    pairs = [(x, y) for sx, x in name_keys(a, a) for sy, y in name_keys(b, b) if sx == sy]
    return max((SequenceMatcher(None, x, y).ratio() for x, y in pairs), default=1.0)


def missing_tags(tags: Dict[str, str], item: Dict[str, str]) -> Dict[str, str]:
    """name:ar and name:en the element lacks. `item`: name_ar, name_en of its Wikidata item."""
    name = (tags.get("name") or tags.get("name:ar") or tags.get("name:en") or "").strip()
    ar, en = (item.get("name_ar") or "").strip(), (item.get("name_en") or "").strip()
    arabic, latin = bool(_RE_ARABIC.search(name)), bool(_RE_LATIN.search(name))
    out = {}
    same_script = ar if arabic else en
    if name and (
            match_names_composite(name if arabic else "", "" if arabic else name, ar, en) < MIN_NAME_AGREEMENT
            or same_script and _equal_letters(name, same_script) < MIN_EQUAL_LETTERS):
        return out  # the item has another name, so its other names may not fit either
    if ar and not tags.get("name:ar") and _RE_PLAIN_AR.match(ar):
        if not arabic:
            out["name:ar"] = ar
        elif not latin and normalize_arabic(name) == normalize_arabic(ar):
            out["name:ar"] = name
    if en and not tags.get("name:en") and _RE_PLAIN_EN.match(en):
        if not latin:
            out["name:en"] = en
        elif not arabic and _latin_key(name) == _latin_key(en):
            out["name:en"] = name
    return {k: v for k, v in out.items() if len(v) <= 255}


def missing_tags_finding(obj: Dict[str, Any], item: Dict[str, str], osm_summary: Dict, wd_summary: Dict) -> Optional[Dict]:
    tags = missing_tags(obj["tags"], item)
    if not tags:
        return None
    return {
        "osm_type": obj["osm_type"], "osm_id": obj["osm_id"], "qid": obj["qid"],
        "kind": "missing_tags", "subkind": "from_wikidata", "confidence": 0.8,
        "reasons": ["The linked Wikidata item has names this element lacks"],
        "suggested_fix": {"target": "osm", "action": "check_names", "tags": tags},
        "osm": osm_summary, "wikidata": wd_summary,
    }


class ItemIndex:
    """Finds Wikidata items by name: near a position, or anywhere for items without coordinates."""

    def __init__(self, items: Iterable[Tuple[Optional[float], Optional[float], str, str]]):
        self.grid = defaultdict(list)
        self.unlocated: Set[Tuple[str, str]] = set()
        for lat, lon, name_ar, name_en in items:
            if lat is None:
                self.unlocated |= name_keys(name_ar, name_en)
            else:
                self.grid[int(lat / GRID), int(lon / GRID)].append((lat, lon, name_ar or "", name_en or ""))

    def has_similar(self, lat: float, lon: float, name_ar: str, name_en: str) -> bool:
        keys = name_keys(name_ar, name_en)
        if keys & self.unlocated:
            return True
        cx, cy = int(lat / GRID), int(lon / GRID)
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for ilat, ilon, ar, en in self.grid.get((cx + dx, cy + dy), ()):
                    if lat_lon_distance_m(lat, lon, ilat, ilon) > SIMILAR_ITEM_M:
                        continue
                    if max(string_similarity(name_ar, ar), string_similarity(name_en, en)) >= SIMILAR_ITEM_SIM or any(
                            lang == other and SequenceMatcher(None, key, name).ratio() >= SAME_SPELLING
                            for lang, key in keys for other, name in name_keys(ar, en)):
                        return True
        return False


def no_item_finding(element: Tuple, index: ItemIndex) -> Optional[Dict]:
    """`element`: (osm_type, osm_id, lat, lon, name, name_ar, name_en, main_key, main_val)."""
    otype, oid, lat, lon, name, name_ar, name_en, key, val = element
    name_ar = name_ar or (name if _RE_ARABIC.search(name or "") else "")
    name_en = name_en or (name if name and not _RE_ARABIC.search(name) else "")
    if (key, val) not in NEW_ITEM_KINDS or not _RE_PLAIN_AR.match(name_ar) or not _RE_PLAIN_EN.match(name_en):
        return None
    if _RE_ARABIC.search(name or "") and string_similarity(name, name_ar) < SIMILAR_ITEM_SIM:
        return None  # name and name:ar contradict each other
    if key == "amenity" and not _RE_UNIVERSITY.match(name_ar) or index.has_similar(lat, lon, name_ar, name_en):
        return None
    return {
        "osm_type": otype, "osm_id": oid, "qid": "",
        "kind": "no_item", "subkind": val, "confidence": 0.5,
        "reasons": [f"No similar Wikidata item within {SIMILAR_ITEM_M // 1000} km"],
        "suggested_fix": {"target": "wikidata", "action": "create_item"},
        "osm": {"type": otype, "id": oid, "name": name, "name_ar": name_ar, "name_en": name_en,
                "lat": lat, "lon": lon, "main_key": key, "main_val": val},
        "wikidata": None,
    }


def no_item_findings(elements: List[Tuple], index: ItemIndex, skip: Set[str]) -> List[Dict]:
    """`skip`: refs already suggested for an item. Two elements of one place would give two items: keep neither."""
    found = [f for e in elements if f"{e[0]}{e[1]}" not in skip for f in [no_item_finding(e, index)] if f]
    out = []
    by_name = defaultdict(list)
    for f in found:
        by_name[normalize_arabic(f["osm"]["name_ar"], strip_al=True)].append(f)
    for group in by_name.values():
        for f in group:
            if not any(g is not f and lat_lon_distance_m(
                    f["osm"]["lat"], f["osm"]["lon"], g["osm"]["lat"], g["osm"]["lon"]) <= SIMILAR_ITEM_M for g in group):
                out.append(f)
    return out


def drop_known_names(findings: List[Dict], country_qid: str, query: Callable = fetch_sparql) -> List[Dict]:
    """
    Drops places whose exact name an item of the country has, of any class: the caches hold only the classes
    this app maps. Villages may share a name, so for places=* only an item nearby or without a position counts.
    """
    names = sorted({f'"{f["osm"][f"name_{lang}"]}"@{lang}' for f in findings for lang in ("ar", "en")})
    positions = defaultdict(list)
    for i in range(0, len(names), 50):  # the names travel in the URL
        rows = query(f"""
        SELECT DISTINCT ?name ?coords WHERE {{
          VALUES ?name {{ {" ".join(names[i:i + 50])} }}
          ?item rdfs:label|skos:altLabel ?name ; wdt:P17 wd:{country_qid} .
          OPTIONAL {{ ?item wdt:P625 ?coords . }}
        }}
        """)
        if rows is None:
            print("  [Reverse QA] Could not check names on Wikidata; no place is offered for a new item.")
            return []
        for row in rows:
            positions[row["name"]["value"]].append(parse_point_coords(row.get("coords", {}).get("value", "")))

    def known(f):
        osm = f["osm"]
        return any(
            osm["main_key"] != "place" or pos is None or lat_lon_distance_m(osm["lat"], osm["lon"], *pos) <= SAME_NAME_M
            for name in (osm["name_ar"], osm["name_en"]) for pos in positions.get(name, ()))
    return [f for f in findings if not known(f)]
