"""
Unit Tests for pipeline.wikidata_fetcher.

Covers:
- WKT point coordinate parsing: Point(lon lat) -> (lat, lon)
- Mosque name regex and university (جامعة) exclusion
- Item classification promoting mosque names to category 6
- Mocked SPARQL execution via fetch_sparql: success, retries, 429 backoff
"""

import re
import sqlite3

import pytest
import responses

import pipeline.wikidata_fetcher as wf
from pipeline.wikidata_fetcher import (
    parse_point_coords,
    classify_item,
    fetch_sparql,
    RE_MOSQUE_NAME,
    RE_MOSQUE_NAME_EN,
    WIKIDATA_SPARQL_URL,
)


def test_parse_point_coords():
    # Standard WKT Point(lon lat)
    coords = parse_point_coords("Point(50.55 26.05)")
    assert coords == (26.05, 50.55)

    # Negative coordinates
    coords_neg = parse_point_coords("Point(-46.67 -24.71)")
    assert coords_neg == (-24.71, -46.67)

    # Coordinates with extra spacing
    coords_space = parse_point_coords("Point(   55.27   25.20 )")
    assert coords_space == (25.20, 55.27)

    # Invalid strings
    assert parse_point_coords("Polygon(((0 0, 1 1)))") is None
    assert parse_point_coords("") is None
    assert parse_point_coords("invalid") is None


def test_mosque_name_regex_excludes_university():
    # Should match mosque words
    assert RE_MOSQUE_NAME.search("مسجد قباء") is not None
    assert RE_MOSQUE_NAME.search("جامع الملك فهد") is not None
    assert RE_MOSQUE_NAME.search("الجامع الكبير") is not None
    assert RE_MOSQUE_NAME.search("مصلى العيد") is not None

    # MUST NOT match "جامعة" (university)
    assert RE_MOSQUE_NAME.search("جامعة الملك سعود") is None
    assert RE_MOSQUE_NAME.search("جامعة الإمام محمد بن سعود") is None
    assert RE_MOSQUE_NAME.search("الجامعة الإسلامية") is None

    # English regex
    assert RE_MOSQUE_NAME_EN.search("Al Rajhi Mosque") is not None
    assert RE_MOSQUE_NAME_EN.search("Grand Masjid") is not None
    assert RE_MOSQUE_NAME_EN.search("King Saud University") is None


def test_classify_item():
    # Mosque name promoted to category 6 (worship)
    cat_id, p31, label = classify_item("جامع النور", "Al Noor Mosque", "Q123", "building")
    assert cat_id == 6
    assert p31 == "Q32815"

    # University should not be promoted to worship
    cat_id_uni, p31_uni, _ = classify_item("جامعة الملك خالد", "King Khalid University", "Q3918", "university")
    assert cat_id_uni != 6


@responses.activate
def test_fetch_sparql_success():
    mock_payload = {
        "results": {
            "bindings": [
                {
                    "item": {"value": "http://www.wikidata.org/entity/Q851"},
                    "coords": {"value": "Point(46.67 24.71)"},
                    "itemLabel_ar": {"value": "المملكة العربية السعودية"},
                    "itemLabel_en": {"value": "Saudi Arabia"},
                }
            ]
        }
    }
    responses.add(
        responses.GET,
        WIKIDATA_SPARQL_URL,
        json=mock_payload,
        status=200,
        content_type="application/sparql-results+json",
    )

    items = fetch_sparql("SELECT ?item WHERE { ... }")
    assert items is not None
    assert len(items) == 1
    assert items[0]["item"]["value"] == "http://www.wikidata.org/entity/Q851"


@responses.activate
def test_fetch_sparql_retry_on_500():
    # First call fails with 500, second succeeds with 200
    mock_payload = {
        "results": {
            "bindings": [
                {
                    "item": {"value": "http://www.wikidata.org/entity/Q100"},
                    "coords": {"value": "Point(50.5 26.2)"},
                }
            ]
        }
    }
    responses.add(responses.GET, WIKIDATA_SPARQL_URL, status=500)
    responses.add(
        responses.GET,
        WIKIDATA_SPARQL_URL,
        json=mock_payload,
        status=200,
        content_type="application/sparql-results+json",
    )

    items = fetch_sparql("SELECT ?item WHERE { ... }", max_retries=2)
    assert items is not None
    assert len(items) == 1
    assert items[0]["item"]["value"] == "http://www.wikidata.org/entity/Q100"


def test_https_wikimedia_upgrades_p18_image_urls():
    from pipeline.wikidata_fetcher import https_wikimedia

    assert https_wikimedia("http://commons.wikimedia.org/wiki/Special:FilePath/A.jpg") == (
        "https://commons.wikimedia.org/wiki/Special:FilePath/A.jpg"
    )
    assert https_wikimedia("http://upload.wikimedia.org/x.png") == "https://upload.wikimedia.org/x.png"
    assert https_wikimedia("https://commons.wikimedia.org/a.jpg") == "https://commons.wikimedia.org/a.jpg"
    assert https_wikimedia("http://example.org/a.jpg") == "http://example.org/a.jpg"
    assert https_wikimedia("") == ""
    assert https_wikimedia(None) == ""


def _binding(qid, name="x"):
    return {
        "item": {"value": f"http://www.wikidata.org/entity/{qid}"},
        "coords": {"value": "Point(50.5 26.2)"},
        "itemLabel_en": {"value": name},
    }


@pytest.fixture
def cache(tmp_path, monkeypatch):
    path = str(tmp_path / "wikidata_cache.db")
    monkeypatch.setattr(wf, "CACHE_DB", path)
    monkeypatch.setattr(wf.time, "sleep", lambda s: None)
    return path


def test_item_in_two_countries_stays_in_both_when_read_from_cache(cache, monkeypatch):
    monkeypatch.setattr(wf, "fetch_sparql", lambda q: [_binding("Q20"), _binding("Q3")])
    for cc in ("AE", "OM"):
        # Sorted by QID number, not in the order WDQS returned them
        assert [i["qid"] for i in wf.fetch_country_wikidata(cc, force_refresh=True)] == ["Q3", "Q20"]
    monkeypatch.setattr(wf, "fetch_sparql", lambda q: pytest.fail("should read the cache"))
    for cc in ("AE", "OM"):
        items = wf.fetch_country_wikidata(cc)
        assert [(i["qid"], i["country"]) for i in items] == [("Q3", cc), ("Q20", cc)]


def test_old_cache_is_migrated_without_losing_rows(cache, monkeypatch):
    conn = sqlite3.connect(cache)
    # The first released layout: keyed by QID, without the columns added later
    conn.execute("""CREATE TABLE wikidata_cache (
        qid TEXT PRIMARY KEY, country_code TEXT NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL,
        cat_id INTEGER NOT NULL, p31_qid TEXT, p31_label TEXT, name_ar TEXT, name_en TEXT, desc_ar TEXT,
        desc_en TEXT, wikipedia_ar TEXT, wikipedia_en TEXT, image_url TEXT, osm_id TEXT, updated_at INTEGER NOT NULL)""")
    conn.execute("INSERT INTO wikidata_cache VALUES ('Q7','OM',23.5,58.4,1,'','','','Muscat','','','','','','n1',99)")
    conn.commit()
    conn.close()

    wf.init_cache_db()
    wf.init_cache_db()  # running again changes nothing
    # Such rows are incomplete, so they are only used when the query for fresh ones fails
    monkeypatch.setattr(wf, "fetch_sparql", lambda q: None)
    [item] = wf.fetch_country_wikidata("OM")
    assert (item["qid"], item["name_en"], item["osm_id"], item["lat"]) == ("Q7", "Muscat", "n1", 23.5)
    monkeypatch.setattr(wf, "fetch_sparql", lambda q: [_binding("Q7", "Muscat"), _binding("Q8")])
    assert len(wf.fetch_country_wikidata("OM")) == 2
    wf.fetch_country_wikidata("AE", force_refresh=True)
    monkeypatch.setattr(wf, "fetch_sparql", lambda q: pytest.fail("the cache is complete now"))
    assert len(wf.fetch_country_wikidata("OM")) == 2


def test_saudi_mosque_queries_cover_every_qid_once(cache, monkeypatch):
    queries = []

    def fake(q):
        queries.append(q)
        return []

    monkeypatch.setattr(wf, "fetch_sparql", fake)
    wf.fetch_country_wikidata("SA", force_refresh=True)
    mosque = [q for q in queries if "FILTER(STRENDS" in q]
    assert sorted(d for q in mosque for d in re.findall(r'STRENDS\(STR\(\?item\), "(\d)"\)', q)) == list("0123456789")
    # Unordered paging returns overlapping pages
    assert not any("OFFSET" in q for q in queries)


@pytest.mark.parametrize("classes, expected", [
    (["Q23413", "Q570116"], (2, "Q23413")),   # known class before an unlisted one
    (["Q33506", "Q132241"], (2, "Q33506")),   # museum that is also a festival stays a museum
    (["Q570116", "Q1190554"], (5, "Q1190554")),  # event before an unlisted class
])
def test_class_and_coordinates_do_not_depend_on_row_order(cache, monkeypatch, classes, expected):
    rows = [
        {**_binding("Q9"), "p31": {"value": f"http://www.wikidata.org/entity/{c}"}, "coords": {"value": f"Point(58.{i} 23.5)"}}
        for c in classes for i in (1, 2)
    ]
    results = []
    for order in (rows, rows[::-1]):
        monkeypatch.setattr(wf, "fetch_sparql", lambda q, order=order: list(order))
        [item] = wf.fetch_country_wikidata("OM", force_refresh=True)
        assert (item["cat"], item["p31"]) == expected
        results.append(item)
    assert results[0] == results[1]


@pytest.mark.parametrize("classes", [["Q1190554"], ["Q1190554", "Q99999999"]])
def test_event_named_after_a_mosque_is_not_a_mosque(cache, monkeypatch, classes):
    from pipeline.physicality_filter import is_physical_mappable

    rows = [{**_binding("Q9", "Grand Mosque seizure"), "p31": {"value": f"http://www.wikidata.org/entity/{c}"}} for c in classes]
    monkeypatch.setattr(wf, "fetch_sparql", lambda q: rows)
    for force in (True, False):  # fresh, then from the cache
        [item] = wf.fetch_country_wikidata("OM", force_refresh=force)
        assert item["p31"] == "Q1190554"
        assert not is_physical_mappable(item)[0]


def test_items_without_coordinates_are_cached_for_a_failed_query(cache, monkeypatch):
    row = _binding("Q5", "Dur")
    row.pop("coords", None)
    row.update({k: {"value": v} for k, v in {
        "p31": "http://www.wikidata.org/entity/Q532", "name_ar": "الدور", "way": "77",
        "near": "http://www.wikidata.org/entity/Q9", "near_en": "South", "near_coords": "Point(50.5 26.1)"}.items()})
    monkeypatch.setattr(wf, "fetch_sparql", lambda q, *a, **k: [row])
    [item] = wf.fetch_items_without_coords("BH", force_refresh=True)
    assert (item["qid"], item["lat"], item["name_ar"], item["osm_id"]) == ("Q5", None, "الدور", "w77")
    assert (item["near_lat"], item["near_lon"], item["near_en"]) == (26.1, 50.5, "South")

    monkeypatch.setattr(wf, "fetch_sparql", lambda q, *a, **k: None)
    assert wf.fetch_items_without_coords("BH", force_refresh=True) == [item]
    assert wf.fetch_items_without_coords("QA", force_refresh=True) == []


def test_two_regions_do_not_say_where_a_place_lies():
    rows = [{"item": {"value": "x/Q5"}, "p31": {"value": "x/Q532"}, "near": {"value": f"x/{q}"},
             "near_coords": {"value": f"Point(50 {lat})"}} for q, lat in (("Q1", 24), ("Q2", 25))]
    [item] = wf._parse_items_without_coords("OM", rows)
    assert item["near_lat"] is None
