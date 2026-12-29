"""
Reverse QA queue place_issue: settlements that OSM or Wikidata holds in two pieces.

duplicate_place: two place=* elements with one name, close together. Links land on one of them at random.
label_link:      a boundary has an item, and the place node that labels it has none.
"""

import re
from collections import defaultdict
from typing import Any, Dict, Iterable, List, NamedTuple, Optional, Set, Tuple

from pipeline.link_evidence import name_keys
from pipeline.ml_matcher import lat_lon_distance_m

DUPLICATE_M = 500
# place=locality is left out: an area without people may share its name with the village next to it
SETTLEMENTS = frozenset({
    "city", "town", "village", "hamlet", "isolated_dwelling", "suburb", "quarter", "neighbourhood",
})
_RE_ARABIC = re.compile(r"[\u0600-\u06FF]")
_RE_ADMIN_WORD = re.compile(r"^(?:محافظة|مديرية|مدينة|بلدية|منطقة|ولاية|حي|قرية)\s+")


class Place(NamedTuple):
    osm_type: str
    osm_id: int
    lat: float
    lon: float
    name: str
    name_ar: str
    name_en: str
    main_key: str
    main_val: str
    qid: str

    @property
    def ref(self) -> str:
        return f"{self.osm_type}{self.osm_id}"

    @property
    def summary(self) -> Dict[str, Any]:
        return {"type": self.osm_type, "id": self.osm_id, "name": self.name, "name_ar": self.name_ar, "name_en": self.name_en,
                "lat": self.lat, "lon": self.lon, "main_key": self.main_key, "main_val": self.main_val}


def names_by_script(name: str, name_ar: str, name_en: str) -> Tuple[str, str]:
    """(Arabic, English) names; the script of name=* decides which one it stands in for."""
    name = name or ""
    arabic = _RE_ARABIC.search(name)
    return name_ar or (name if arabic else ""), name_en or ("" if arabic else name)


def _keys(place: Place) -> Set[Tuple[str, str]]:
    return name_keys(*names_by_script(place.name, place.name_ar, place.name_en))


def _numbers(place: Place) -> Set[int]:
    """"Springs 10" and "Springs 9" are two places."""
    return {int(n) for n in re.findall(r"\d+", f"{place.name} {place.name_ar} {place.name_en}")}


def duplicate_places(places: Iterable[Place]) -> List[Dict[str, Any]]:
    """One finding per pair. An element is reported once; the element without an item comes first."""
    by_name = defaultdict(list)
    for p in places:
        # A boundary relation next to its place node is how OSM maps a town
        if p.main_key == "place" and p.main_val in SETTLEMENTS and p.osm_type != "r":
            for key in _keys(p):
                by_name[key].append(p)
    pairs = {}
    for group in by_name.values():
        for i, a in enumerate(group):
            for b in group[i + 1:]:
                metres = round(lat_lon_distance_m(a.lat, a.lon, b.lat, b.lon))
                # Two elements with one item are already a conflict (reverse_matcher.preclassify_multi_tagged)
                if metres <= DUPLICATE_M and _numbers(a) == _numbers(b) and not (a.qid and a.qid == b.qid):
                    pairs[tuple(sorted((a, b), key=lambda p: (bool(p.qid), p.ref)))] = metres
    out = []
    reported = set()
    for (a, b), metres in sorted(pairs.items(), key=lambda pair: (pair[1], pair[0][0].ref, pair[0][1].ref)):
        if a.ref in reported:
            a, b = b, a
        if a.ref in reported:
            continue
        reported.add(a.ref)
        reasons = [f"Another place with this name is {metres} m away: {b.ref} (place={b.main_val})"]
        if a.qid and b.qid:
            reasons.append(f"The two are linked to different items: {a.qid} and {b.qid}")
        elif a.qid or b.qid:
            reasons.append(f"Only {a.ref if a.qid else b.ref} is linked to an item: {a.qid or b.qid}")
        out.append({
            "osm_type": a.osm_type, "osm_id": a.osm_id, "qid": a.qid,
            "kind": "place_issue", "subkind": "duplicate_place", "confidence": 0.8 if a.main_val == b.main_val else 0.6,
            "reasons": reasons,
            "suggested_fix": {"target": "review", "action": "merge_places", "value": b.ref},
            "osm": a.summary, "wikidata": None,
        })
    return out


def label_link(boundary: Dict[str, Any], node: Optional[Place], wd_summary: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """`boundary`: a linked relation (its tags, names and qid) whose member with the role "label" is `node`."""
    if not node or node.qid or node.main_key != "place" or boundary["tags"].get("boundary") != "administrative":
        return None
    # A governorate and the town it is named after are two items
    level = boundary["tags"].get("admin_level", "")
    if node.main_val in SETTLEMENTS and level.isdigit() and int(level) <= 6:
        return None
    ar, en = names_by_script(boundary["name"], boundary["name_ar"], boundary["name_en"])
    node_ar, node_en = names_by_script(node.name, node.name_ar, node.name_en)
    if not name_keys(_RE_ADMIN_WORD.sub("", ar), en) & name_keys(_RE_ADMIN_WORD.sub("", node_ar), node_en):
        return None
    return {
        "osm_type": node.osm_type, "osm_id": node.osm_id, "qid": boundary["qid"],
        "kind": "place_issue", "subkind": "label_link", "confidence": 0.85,
        "reasons": [f"This place is the label of the boundary r{boundary['osm_id']}, which is linked to {boundary['qid']}"],
        "suggested_fix": {"target": "osm", "action": "add_tags", "tag": "wikidata", "value": boundary["qid"],
                          "tags": {"wikidata": boundary["qid"]}},
        "osm": node.summary, "wikidata": wd_summary,
    }
