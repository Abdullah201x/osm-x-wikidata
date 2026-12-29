"""Links by tags and names (pipeline/link_evidence.py) and the mappers' rejections. Offline."""

import pytest
import requests

from pipeline.link_evidence import (
    parse_wikipedia_tag, region_links, resolve_articles, stated_links, website_key, website_links, wikipedia_links,
)
from pipeline.rejections import describe_fix, fetch_rejections


class Reply:
    def __init__(self, data):
        self.data = data

    def raise_for_status(self):
        pass

    def json(self):
        return self.data


def element(oid, lat=24.0, lon=46.0, name="", key="place", val="village", en=""):
    return ("n", oid, lat, lon, name, "", en, key, val)


def item(qid, lat=24.0, lon=46.0, **extra):
    return {"qid": qid, "lat": lat, "lon": lon, "cat": 1, "p31": "Q532", "name_ar": "", "name_en": "", **extra}


@pytest.mark.parametrize("value, expected", [
    ("ar:الزلاق", ("ar", "الزلاق")),
    ("en:King_Fahd Causeway", ("en", "King Fahd Causeway")),
    ("https://en.m.wikipedia.org/wiki/Al_Khobar", ("en", "Al Khobar")),
    ("الزلاق", ("ar", "الزلاق")),
    ("en:Riyadh#History", None),
    ("", None),
])
def test_parse_wikipedia_tag(value, expected):
    assert parse_wikipedia_tag(value) == expected


def test_articles_follow_redirects_and_skip_disambiguation_pages():
    def get(url, **kw):
        if url.startswith("https://ar."):
            raise requests.ConnectionError("down")
        return Reply({"query": {
            "redirects": [{"from": "Khobar", "to": "Al Khobar"}],
            "pages": {"1": {"title": "Al Khobar", "pageprops": {"wikibase_item": "Q1"}},
                      "2": {"title": "Sur", "pageprops": {"wikibase_item": "Q2", "disambiguation": ""}},
                      "-1": {"title": "Nowhere", "missing": ""}}}})
    assert resolve_articles([("en", "Khobar"), ("en", "Sur"), ("en", "Nowhere"), ("ar", "x")], get) == {("en", "Khobar"): "Q1"}


def test_wikipedia_links_need_one_element_within_reach():
    elements = {"n1": element(1), "n2": element(2, lat=25.0), "n3": element(3), "n4": element(4)}
    articles = {"n1": ("ar", "a"), "n2": ("ar", "b"), "n3": ("ar", "c"), "n4": ("ar", "c")}
    qids = {("ar", "a"): "Q1", ("ar", "b"): "Q2", ("ar", "c"): "Q3"}
    links = wikipedia_links([item("Q1"), item("Q2"), item("Q3")], elements, articles, qids)
    assert {q: link.element[1] for q, link in links.items()} == {"Q1": 1}


def test_website_links_need_a_similar_name_and_a_site_of_its_own():
    assert website_key("https://www.Example.sa/ar/?x=1") == website_key("http://example.sa/ar")
    hotel = {"cat": 1, "p31": "Q27686", "name_en": "Hilton Riyadh"}
    elements = {"n1": element(1, name="Hilton Riyadh", en="Hilton Riyadh", key="tourism", val="hotel")}
    sites = {"n1": "https://hilton.example"}
    assert set(website_links([item("Q1", website="hilton.example", **hotel)], elements, sites)) == {"Q1"}
    assert not website_links([item("Q1", website="hilton.example", **{**hotel, "name_en": "Marriott"})], elements, sites)
    assert not website_links([item(q, website="hilton.example", **hotel) for q in ("Q1", "Q2")], elements, sites)


def test_stated_links_take_the_element_the_item_names():
    links = stated_links([item("Q1", osm_id="n1"), item("Q2", osm_id="n9"), item("Q3")], {"n1": element(1)})
    assert {q: link.via for q, link in links.items()} == {"Q1": "osm_id"}


def test_region_links_need_a_name_that_is_unique_in_the_region():
    village = item("Q1", None, None, name_ar="العين", near_lat=24.1, near_lon=46.0)
    one = element(1, name="العين")
    assert set(region_links([village], [one], [])) == {"Q1"}
    assert not region_links([village], [one, element(2, lat=24.2, name="العين")], [])
    assert not region_links([village], [element(1, lat=26.0, name="العين")], [])
    # An item with coordinates and the same name is already there
    assert not region_links([village], [one], [item("Q5", name_ar="العين")])
    # Two items for one place: at least one is wrong
    assert not region_links([village, {**village, "qid": "Q2"}], [one], [])


def test_two_mappers_reject_a_suggestion():
    row = {"osm_type": "n", "osm_id": 1, "qid": "Q1", "kind": "candidate", "fix": "link"}
    rows = [{**row, "reason": "other", "mappers": 1}, {**row, "reason": "not_same_place", "mappers": 1},
            {**row, "osm_id": 2, "mappers": 1}]
    assert fetch_rejections(lambda *a, **k: Reply({"items": rows})) == {("n1", "Q1", "candidate", "link")}
    assert fetch_rejections(lambda *a, **k: Reply({"unexpected": 1})) == frozenset()


def test_the_api_and_the_pipeline_describe_a_fix_the_same_way():
    from app.routers.feedback import _describe_fix
    for fix in ({"action": "remove_tag", "tag": "wikidata"}, {"action": "migrate_tag", "to_tag": "brand:wikidata", "value": "Q1"},
                {"action": "add_claim", "property": "P402", "value": "7"},
                {"action": "check_names", "tags": {"name:ar": "الزلاق"}}, {}, None):
        assert describe_fix(fix) == _describe_fix(fix)
