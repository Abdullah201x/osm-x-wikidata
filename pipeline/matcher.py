"""
Matcher Engine: Correlates Wikidata Items with Local OSM Data.
Determines status for each item:
- 0: MISSING_IN_OSM (Wikidata entity with no OSM counterpart)
- 1: CANDIDATE_MATCH (shared Wikipedia article or website, ML match, or same name in the region; unlinked OSM object)
- 2: LINKED (Already has direct wikidata=* tag in OSM)

Applies Machine Learning candidate conflation and filters non-physical entities.
"""

import sqlite3
from urllib.parse import unquote
from typing import Dict, FrozenSet, List, Any, Sequence, Tuple
from pipeline.config import GCC_COUNTRIES
from pipeline.pbf_extractor import OSM_CACHE_DB
from pipeline.physicality_filter import is_physical_mappable
from pipeline.link_evidence import (
    Link, parse_wikipedia_tag, ref_of, region_links, resolve_articles, stated_links, website_links, wikipedia_links,
)
from pipeline.ml_matcher import load_or_train_matcher, find_ml_candidate, match_evidence
from pipeline.rejections import Rejection

def article_title(url: str) -> str:
    """Human title of a Wikipedia article URL ('.../wiki/Al_Khobar' -> 'Al Khobar'), or ''."""
    _, found, slug = url.partition("/wiki/")
    return unquote(slug).replace("_", " ").strip() if found else ""


def _exact_links(
    wd_items: List[Dict[str, Any]], items_without_coords: Sequence[Dict[str, Any]], rows: List[Tuple],
    linked_map: Dict[str, str], rejected: set,
) -> Dict[str, Link]:
    """Links by OSM id, Wikipedia article or website. `rows` are candidates with their wikipedia and website tags."""
    stated = {it["osm_id"] for it in (*wd_items, *items_without_coords) if it.get("osm_id")}
    elements = {ref: r[:9] for r in rows for ref in [ref_of(r)] if r[9] or r[10] or ref in stated}
    articles = {ref_of(r): parse_wikipedia_tag(r[9]) for r in rows if r[9]}
    articles = {ref: article for ref, article in articles.items() if article}
    websites = {ref_of(r): r[10] for r in rows if r[10]}
    unlinked = [it for it in (*wd_items, *items_without_coords)
                if it["qid"] not in linked_map and is_physical_mappable(it)[0]]
    links = website_links(unlinked, elements, websites)
    if articles:
        links.update(wikipedia_links(unlinked, elements, articles, resolve_articles(articles.values())))
    links.update(stated_links(unlinked, elements))
    # One element belongs to one item; the order is the strength of the evidence
    owners: Dict[str, str] = {}
    for qid, link in sorted(links.items(), key=lambda kv: ("osm_id", "wikipedia", "website").index(kv[1].via)):
        if (ref_of(link.element), qid) not in rejected:
            owners.setdefault(ref_of(link.element), qid)
    return {qid: links[qid] for qid in owners.values()}


def _describe_link(item: Dict[str, Any], link: Link) -> Tuple[str, str, Dict[str, Any]]:
    """(osm_ref, cand_info, evidence). No "% Match" in cand_info: there is no model score."""
    name = link.element[5] or link.element[4] or link.element[6] or ""
    evidence: Dict[str, Any] = {"via": link.via}
    if item["lat"] is not None:
        return ref_of(link.element), f"{link.distance_m}m | {name}", evidence
    evidence["no_coords"] = True
    if link.via == "region":
        evidence.update({k: item[k] for k in ("near_ar", "near_en") if item.get(k)})
    return ref_of(link.element), name, evidence


def _compact_row(item: Dict[str, Any], lat: float, lon: float, status: int, osm_ref: str, cand_info: str) -> List[Any]:
    """
    Compact tuple schema (NSI-aligned):
    [0: qid_num, 1: lat, 2: lon, 3: cat_id, 4: status, 5: name_ar, 6: name_en, 7: p31,
     8: osm_ref, 9: cand_info, 10: image, 11: wiki_ar, 12: website, 13: dissolution_year, 14: social_pipe]
    """
    qid = item["qid"]
    social = [item.get(k, "") for k in ("twitter", "instagram", "facebook")]
    return [
        int(qid[1:]) if qid.startswith("Q") and qid[1:].isdigit() else 0,
        lat, lon, item["cat"], status, item["name_ar"], item["name_en"], item["p31"], osm_ref, cand_info,
        item.get("image", ""), item.get("wikipedia_ar", ""), item.get("website", ""), item.get("dissolved", ""),
        "|".join(social) if any(social) else "",
    ]


def match_country_items(
    country_code: str,
    wd_items: List[Dict[str, Any]],
    items_without_coords: Sequence[Dict[str, Any]] = (),
    rejections: FrozenSet[Rejection] = frozenset(),
) -> Dict[str, Any]:
    """
    Matches Wikidata items for a country against the local OSM database in OSM_CACHE_DB.
    `items_without_coords` are published only when an OSM element is found for them, at its position.
    `rejections` are candidates that mappers marked as wrong; they are not suggested again.
    Filters non-physical entities and runs ML candidate conflation.
    Returns the compiled compact dataset and statistics.
    """
    country_code = country_code.upper()
    c_info = GCC_COUNTRIES[country_code]

    # Load / initialize the trained ML candidate matching model
    clf = load_or_train_matcher()

    conn = sqlite3.connect(OSM_CACHE_DB)
    cursor = conn.cursor()

    # Pre-index all linked QIDs for instant O(1) lookup
    cursor.execute("""
    SELECT qid, osm_type, osm_id, lat, lon, name, name_ar, name_en, main_key, main_val FROM osm_linked
    """)
    linked_map = {}
    linked_elements = {}
    for qid, *element in cursor.fetchall():
        otype, oid = element[:2]
        linked_elements[f"{otype}{oid}"] = tuple(element)
        qids = [q.strip() for q in qid.split(";") if q.strip()]
        for q in qids:
            # An element tagged with this QID alone is a better link than one sharing it (wikidata=Q1;Q2)
            if len(qids) == 1 or q not in linked_map:
                linked_map[q] = f"{otype}{oid}"

    # Load candidate POIs for the country's bounding box
    bbox = c_info["bbox"]
    cursor.execute("""
    SELECT osm_type, osm_id, lat, lon, name, name_ar, name_en, main_key, main_val, wikipedia, website
    FROM osm_candidates
    WHERE lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?
    """, (bbox[0] - 0.2, bbox[2] + 0.2, bbox[1] - 0.2, bbox[3] + 0.2))
    rows = cursor.fetchall()
    conn.close()
    candidates = [r[:9] for r in rows]

    print(f"  [Matcher] Loaded {len(linked_map):,} linked OSM objects and {len(candidates):,} candidate POIs for {country_code}.")

    # Build a spatial grid for candidates (0.05 degree cells ~ 5km)
    GRID_SIZE = 0.05
    grid: Dict[Tuple[int, int], List[Tuple]] = {}
    for c in candidates:
        gx = int(c[2] / GRID_SIZE)
        gy = int(c[3] / GRID_SIZE)
        cell = (gx, gy)
        if cell not in grid:
            grid[cell] = []
        grid[cell].append(c)

    rejected = {(ref, qid) for ref, qid, kind, _ in rejections if kind == "candidate"}
    exact = _exact_links(wd_items, items_without_coords, rows, linked_map, rejected)
    claimed = {ref_of(link.element) for link in exact.values()}

    compiled_items = []
    evidence = {}
    wikipedia_en = {}  # qid -> English article title; kept beside the rows, whose 15 slots are a fixed contract
    counts = {
        "total": 0,
        "missing": 0,
        "candidates": 0,
        "linked": 0,
        "filtered_non_physical": 0
    }

    for item in wd_items:
        qid = item["qid"]
        lat = item["lat"]
        lon = item["lon"]

        # Check 1: Direct link (always preserve elements already mapped in OSM)
        if qid in linked_map:
            status = 2  # LINKED
            osm_ref = linked_map[qid]
            counts["linked"] += 1
            cand_info = ""
        else:
            # Physicality & Ground Truth Filter:
            # Drop events, disasters, timelines, and blank GeoNames imports from missing queue
            is_valid, filter_reason = is_physical_mappable(item)
            if not is_valid:
                counts["filtered_non_physical"] += 1
                continue

            # Check 2: the item's own OSM id, a shared Wikipedia article or website, else ML candidate search within 400m
            gx = int(lat / GRID_SIZE)
            gy = int(lon / GRID_SIZE)

            nearby_cands = []
            for dx in (-1, 0, 1):
                for dy in (-1, 0, 1):
                    cell = (gx + dx, gy + dy)
                    if cell in grid and qid not in exact:
                        nearby_cands.extend(
                            c for c in grid[cell] if ref_of(c) not in claimed and (ref_of(c), qid) not in rejected)

            # Run ML Candidate Matcher (Threshold = 0.60)
            ml_match = find_ml_candidate(clf, item, nearby_cands, threshold=0.60)

            if qid in exact:
                status = 1  # CANDIDATE_MATCH
                osm_ref, cand_info, evidence[qid] = _describe_link(item, exact[qid])
                counts["candidates"] += 1
            elif ml_match:
                best_cand, prob, dist = ml_match
                status = 1  # CANDIDATE_MATCH
                osm_ref = f"{best_cand[0]}{best_cand[1]}"
                cand_name = best_cand[5] or best_cand[4] or best_cand[6] or ""
                cand_info = f"{int(prob * 100)}% Match | {dist}m | {cand_name}"
                evidence[qid] = match_evidence(item, best_cand, dist)
                counts["candidates"] += 1
            else:
                status = 0  # MISSING_IN_OSM
                osm_ref = ""
                cand_info = ""
                counts["missing"] += 1

        en_title = article_title(item.get("wikipedia_en", ""))
        if en_title:
            wikipedia_en[qid] = en_title
        compiled_items.append(_compact_row(item, lat, lon, status, osm_ref, cand_info))

    # Items without coordinates: published only with an OSM element, at its position
    known = {it["qid"] for it in wd_items}
    homeless = [it for it in items_without_coords if it["qid"] not in known and is_physical_mappable(it)[0]]
    taken = {row[8] for row in compiled_items if row[8]} | set(linked_elements)
    by_region = {
        qid: link for qid, link in region_links(
            [it for it in homeless if it["qid"] not in linked_map and it["qid"] not in exact],
            candidates + list(linked_elements.values()), wd_items,
        ).items() if ref_of(link.element) not in taken and (ref_of(link.element), qid) not in rejected
    }
    for item in homeless:
        qid = item["qid"]
        link = exact.get(qid) or by_region.get(qid)
        if qid in linked_map:
            element = linked_elements[linked_map[qid]]
            if element[2] == 0.0:
                continue  # a relation whose position is unknown
            status, osm_ref, cand_info = 2, linked_map[qid], ""
            counts["linked"] += 1
        elif link:
            element, status = link.element, 1
            osm_ref, cand_info, evidence[qid] = _describe_link(item, link)
            counts["candidates"] += 1
        else:
            continue
        en_title = article_title(item["wikipedia_en"])
        if en_title:
            wikipedia_en[qid] = en_title
        compiled_items.append(_compact_row(item, element[2], element[3], status, osm_ref, cand_info))
    compiled_items.sort(key=lambda row: row[0])
    vias = [e["via"] for e in evidence.values() if "via" in e]
    print(f"  [Matcher] Without the model: {vias.count('osm_id')} by OSM id, {vias.count('wikipedia')} by Wikipedia article, "
          f"{vias.count('website')} by website, {vias.count('region')} by name in the region.")

    counts["total"] = len(compiled_items)
    print(f"  [Matcher Results {country_code}] Total: {counts['total']:,} | Linked: {counts['linked']:,} | ML Candidates: {counts['candidates']:,} | Clean Missing: {counts['missing']:,} | Filtered Non-Physical: {counts['filtered_non_physical']:,}")

    return {
        "country": country_code,
        "country_name_en": c_info["name_en"],
        "country_name_ar": c_info["name_ar"],
        "center": c_info["center"],
        "zoom": c_info["default_zoom"],
        "counts": counts,
        "match_evidence": evidence,
        "wikipedia_en": wikipedia_en,
        "items": compiled_items
    }
