"""
Links that need no trained model: the tags or the name already identify the Wikidata item.

0. osm_id:    the item itself names the OSM element (P11693, P10689, P402).
1. wikipedia: an OSM element's wikipedia=* tag names the article of the item.
2. website:   the item and exactly one element share a website, and their names agree.
3. region:    the item has no coordinates, but exactly one place of that name lies near its region (P131).

Every result is a suggestion for a mapper, never an edit.
"""

import re
from collections import defaultdict
from typing import Any, Callable, Dict, Iterable, List, NamedTuple, Optional, Set, Tuple
from urllib.parse import unquote

import requests

from pipeline.arabic_normalizer import normalize_arabic
from pipeline.ml_matcher import (
    compute_category_compatibility, extract_pair_features, has_facility_type_conflict, lat_lon_distance_m,
)
from pipeline.wikidata_fetcher import USER_AGENT

WIKIPEDIA_MAX_M = 20_000   # the centre of a city or mountain can be this far off; beyond it the tag is wrong
WEBSITE_MAX_M = 5_000
WEBSITE_MIN_SIM = 0.5      # a faculty or a branch often carries the website of the whole university or ministry
REGION_MAX_M = 40_000
DUPLICATE_ITEM_M = 5_000   # an item with coordinates and the same name this close is the better one

SETTLEMENT_CLASSES = frozenset({"Q486972", "Q532", "Q123705", "Q515", "Q3957", "Q5084"})
SETTLEMENT_PLACES = frozenset({
    "city", "town", "village", "hamlet", "isolated_dwelling", "suburb", "neighbourhood", "quarter", "locality",
})

_RE_ARTICLE_URL = re.compile(r"^https?://([a-z-]+)\.(?:m\.)?wikipedia\.org/wiki/(.+)$", re.IGNORECASE)
_RE_LANG_TITLE = re.compile(r"^([a-z]{2,3}(?:-[a-z]+)?):\s*(.+)$")
_RE_ARABIC = re.compile(r"[\u0600-\u06FF]")
_RE_EN_ARTICLE = re.compile(r"^(?:al|as|ash|ad|ar|az|an|at)[ -]")


class Link(NamedTuple):
    element: Tuple   # (osm_type, osm_id, lat, lon, name, name_ar, name_en, main_key, main_val)
    distance_m: int
    via: str


def ref_of(element: Tuple) -> str:
    return f"{element[0]}{element[1]}"


def parse_wikipedia_tag(value: str) -> Optional[Tuple[str, str]]:
    """(language, title) of a wikipedia=* value, or None. A link to a section is about something smaller."""
    value = (value or "").strip()
    if not value or "#" in value or len(value) > 200:
        return None
    m = _RE_ARTICLE_URL.match(value) or _RE_LANG_TITLE.match(value)
    if m:
        lang, title = m.group(1).lower(), unquote(m.group(2))
    else:
        lang, title = ("ar" if _RE_ARABIC.search(value) else "en"), value
    title = title.replace("_", " ").strip()
    return (lang, title) if title and "|" not in title else None


def resolve_articles(articles: Iterable[Tuple[str, str]], get: Callable = requests.get) -> Dict[Tuple[str, str], str]:
    """QID by (language, title), following redirects. Unknown titles, disambiguation pages and failed lookups are left out."""
    by_lang = defaultdict(list)
    for lang, title in sorted(set(articles)):
        by_lang[lang].append(title)
    found = {}
    for lang, titles in by_lang.items():
        for i in range(0, len(titles), 50):
            batch = titles[i:i + 50]
            try:
                r = get(f"https://{lang}.wikipedia.org/w/api.php", timeout=30, headers={"User-Agent": USER_AGENT}, params={
                    "action": "query", "format": "json", "redirects": 1, "prop": "pageprops", "titles": "|".join(batch),
                })
                r.raise_for_status()
                query = r.json()["query"]
            except (requests.RequestException, ValueError, KeyError) as e:
                print(f"  [Link evidence] {lang}.wikipedia.org lookup failed ({e}); {len(batch)} articles skipped.")
                continue
            renamed = {x["from"]: x["to"] for key in ("normalized", "redirects") for x in query.get(key, [])}
            props = {p.get("title"): p.get("pageprops", {}) for p in query.get("pages", {}).values()}
            for title in batch:
                page = title
                for _ in range(3):  # normalized, then redirected
                    page = renamed.get(page, page)
                item = props.get(page, {})
                if item.get("wikibase_item") and "disambiguation" not in item:
                    found[lang, title] = item["wikibase_item"]
    return found


def website_key(url: str) -> str:
    """Host and path of a website without scheme, www., query or trailing slash."""
    url = re.sub(r"^https?://", "", (url or "").strip().lower())
    return re.sub(r"[?#].*$", "", url.removeprefix("www.")).rstrip("/")


def _plausible(item: Dict[str, Any], element: Tuple) -> bool:
    return not has_facility_type_conflict(item["p31"], element[7], element[8]) and (
        compute_category_compatibility(item["cat"], item["p31"], element[7], element[8]) > -1.0)


def _distance(item: Dict[str, Any], element: Tuple) -> float:
    """0 for an item without coordinates."""
    if item.get("lat") is None:
        return 0.0
    return lat_lon_distance_m(item["lat"], item["lon"], element[2], element[3])


def stated_links(items: List[Dict], elements: Dict[str, Tuple]) -> Dict[str, Link]:
    """Items that carry the id of an element. `osm_id` is "n123", "w123" or "r123"."""
    links = {}
    for item in items:
        element = elements.get(item.get("osm_id", ""))
        if element and _plausible(item, element) and _distance(item, element) <= WIKIPEDIA_MAX_M:
            links[item["qid"]] = Link(element, round(_distance(item, element)), "osm_id")
    return links


def wikipedia_links(items: List[Dict], elements: Dict[str, Tuple], articles: Dict[str, Tuple[str, str]],
                    qids: Dict[Tuple[str, str], str]) -> Dict[str, Link]:
    """`articles`: article by element ref; `qids`: result of resolve_articles()."""
    claims = defaultdict(list)
    for ref, article in articles.items():
        if article in qids:
            claims[qids[article]].append(elements[ref])
    links = {}
    for item in items:
        claimed = claims.get(item["qid"], [])
        if len(claimed) == 1 and _plausible(item, claimed[0]):
            dist = _distance(item, claimed[0])
            if dist <= WIKIPEDIA_MAX_M:
                links[item["qid"]] = Link(claimed[0], round(dist), "wikipedia")
    return links


def website_links(items: List[Dict], elements: Dict[str, Tuple], websites: Dict[str, str]) -> Dict[str, Link]:
    """`websites`: website by element ref."""
    by_site_item, by_site_element = defaultdict(list), defaultdict(list)
    for item in items:
        if website_key(item.get("website", "")):
            by_site_item[website_key(item["website"])].append(item)
    for ref, url in websites.items():
        by_site_element[website_key(url)].append(elements[ref])
    links = {}
    for site, sharing in by_site_item.items():
        matches = by_site_element.get(site, [])
        if len(sharing) != 1 or len(matches) != 1:
            continue
        item, element = sharing[0], matches[0]
        dist = _distance(item, element)
        if dist <= WEBSITE_MAX_M and _plausible(item, element) and (
                extract_pair_features(item, element, dist)[1] >= WEBSITE_MIN_SIM):
            links[item["qid"]] = Link(element, round(dist), "website")
    return links


def name_keys(name_ar: str, name_en: str) -> Set[Tuple[str, str]]:
    keys = {("ar", normalize_arabic(name_ar or "", strip_al=True)),
            ("en", re.sub(r"[^a-z]", "", _RE_EN_ARTICLE.sub("", (name_en or "").lower())))}
    return {k for k in keys if k[1]}


def region_links(items: List[Dict], places: Iterable[Tuple], located_items: Iterable[Dict]) -> Dict[str, Link]:
    """
    Settlements without coordinates, by name within their region (`near_lat`, `near_lon`).

    `places` must hold linked elements too: a name that another place in the region shares proves nothing.
    """
    by_name, located = defaultdict(list), defaultdict(list)
    for p in places:
        if p[7] == "place" and p[8] in SETTLEMENT_PLACES:
            for key in name_keys(p[5] or p[4], p[6]):
                by_name[key].append(p)
    for it in located_items:
        for key in name_keys(it["name_ar"], it["name_en"]):
            located[key].append(it)

    chosen = defaultdict(list)
    for item in items:
        if item["p31"] not in SETTLEMENT_CLASSES or item.get("near_lat") is None:
            continue
        keys = name_keys(item["name_ar"], item["name_en"])
        same_name = {
            ref_of(p): p for key in keys for p in by_name.get(key, ())
            if lat_lon_distance_m(item["near_lat"], item["near_lon"], p[2], p[3]) <= REGION_MAX_M
        }
        if len(same_name) != 1:
            continue
        place = next(iter(same_name.values()))
        if any(lat_lon_distance_m(it["lat"], it["lon"], place[2], place[3]) <= DUPLICATE_ITEM_M
               for key in keys for it in located.get(key, ())):
            continue
        chosen[ref_of(place)].append((item["qid"], place))
    # Two items for one place: at least one is wrong
    return {c[0][0]: Link(c[0][1], 0, "region") for c in chosen.values() if len(c) == 1}
