"""Brands from the Name Suggestion Index (pipeline/nsi.py) and the brand_tags queue."""

import pytest

from pipeline.brand_links import brand_finding
from pipeline.nsi import js_regex, load_nsi, make_simplify

OSM = {"type": "n", "id": 1, "name": "x"}


def finding(tags, country="SA"):
    return brand_finding(OSM, tags, country, load_nsi())


@pytest.mark.parametrize("tags, qid, whole_name", [
    ({"amenity": "pharmacy", "name": "صيدلية النهدي"}, "Q98582564", True),
    ({"amenity": "cafe", "name:en": "STARBUCKS"}, "Q37158", True),
    ({"amenity": "cafe", "name": "Starbucks Olaya"}, "Q37158", False),
    ({"building": "yes", "amenity": "bank", "name": "مصرف الراجحي"}, "Q1761176", True),
])
def test_finds_the_brand(tags, qid, whole_name):
    brand = load_nsi().find(tags, "SA")
    assert (brand.key, brand.qid, brand.whole_name) == ("brand:wikidata", qid, whole_name)


@pytest.mark.parametrize("tags", [
    {"amenity": "pharmacy", "name": "صيدلية"},                      # a generic word
    {"amenity": "cafe", "name": "Starbucks;Costa"},                 # a list
    {"amenity": "cafe", "name": "Starbucks", "not:brand:wikidata": "Q37158"},
    {"amenity": "cafe", "old_name": "Starbucks", "name": "قهوة الحي"},
    {"highway": "residential", "name": "Starbucks"},
    {"amenity": "cafe"},
])
def test_leaves_other_elements_alone(tags):
    assert load_nsi().find(tags, "SA") is None


def test_a_brand_counts_only_in_its_countries():
    index = load_nsi()
    local = next(i for i in index.matcher.items.values() if i["countries"] == ["KW"] and i["tags"].get("name")
                 and i["mainTag"] in i["tags"])
    key, value = local["tkv"].split("/")[1:]
    tags = {key: value, "name": local["tags"]["name"]}
    assert index.find(tags, "KW").qid == local["tags"][local["mainTag"]]
    assert (index.find(tags, "OM") or local) != index.find(tags, "KW")


def test_adds_only_who_runs_the_place_and_keeps_what_is_there():
    f = finding({"amenity": "pharmacy", "name": "النهدي", "name:en": "Nahdi", "brand": "Nahdi"})
    assert (f["kind"], f["subkind"], f["qid"]) == ("brand_tags", "missing_brand", "Q98582564")
    fix = f["suggested_fix"]
    assert (fix["target"], fix["action"], fix["tag"]) == ("osm", "add_tags", "brand:wikidata")
    assert fix["tags"]["brand:wikidata"] == "Q98582564"
    assert "brand" not in fix["tags"] and all(k.startswith("brand:") for k in fix["tags"])


def test_an_existing_brand_link_is_never_overwritten_on_a_name_alone():
    shell = {"amenity": "fuel", "name": "Shell"}
    current = finding(shell)["suggested_fix"]["value"]
    assert finding({**shell, "brand:wikidata": current}) is None
    assert finding({**shell, "brand:wikidata": f"Q1; {current}"}) is None
    other = finding({**shell, "brand:wikidata": "Q154950"})
    assert (other["subkind"], other["qid"], other["suggested_fix"]["target"]) == ("other_brand", "Q154950", "review")
    # Only the first words match: the link that is there knows better
    assert finding({"amenity": "cafe", "name": "Starbucks Olaya", "brand:wikidata": "Q1"}) is None


def test_an_item_the_index_replaced_can_be_repaired():
    index = load_nsi()
    qid = index.find({"amenity": "cafe", "name": "Starbucks"}, "SA").qid
    index.replacements["Q1000000001"] = {"wikidata": qid}
    try:
        fix = finding({"amenity": "cafe", "name": "Starbucks", "brand:wikidata": "Q1000000001"})["suggested_fix"]
    finally:
        del index.replacements["Q1000000001"]
    assert fix == {"target": "osm", "action": "replace_tag", "tag": "brand:wikidata", "value": qid}


def test_key_for_a_brand_item_depends_on_the_element():
    index = load_nsi()
    assert index.key_for("Q1761176", {"amenity": "bank"}) == "brand:wikidata"
    assert index.key_for("Q1761176", {"building": "office", "office": "company"}) is None  # the head office
    assert index.key_for("Q851", {"amenity": "bank"}) is None


def test_simplify_and_regex_behave_like_javascript():
    simplify = make_simplify({"é": "e"})
    assert [simplify(s) for s in ("Café & Co.", "صيدلية النهدي", "Al-Rajhi Bank", None)] == [
        "cafeandco", "صيدليةالنهدي", "alrajhibank", ""]
    assert not js_regex(r"^\w+$").search("النهدي")
    assert js_regex(r"^name:[\w-]+$").search("name:ar")
