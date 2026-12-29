"""Places mapped twice and boundary labels without the boundary's item (pipeline/place_links.py)."""

import pytest

from pipeline.place_links import Place, duplicate_places, label_link


def place(oid, name="الزلاق", lat=26.0, qid="", otype="n", val="village", key="place", name_en=""):
    return Place(otype, oid, lat, 50.0, name, "", name_en, key, val, qid)


def pairs(*places):
    return [(f["osm_id"], f["suggested_fix"]["value"]) for f in duplicate_places(places)]


def test_same_name_close_together_is_one_finding():
    [f] = duplicate_places([place(1), place(2, "زلاق", 26.001, otype="w", val="hamlet")])
    assert (f["kind"], f["subkind"], f["qid"], f["confidence"]) == ("place_issue", "duplicate_place", "", 0.6)
    assert f["suggested_fix"] == {"target": "review", "action": "merge_places", "value": "w2"}
    assert f["reasons"] == ["Another place with this name is 111 m away: w2 (place=hamlet)"]


@pytest.mark.parametrize("other", [
    place(2, lat=26.01),                       # 1.1 km away
    place(2, "الدور"),
    place(2, otype="r"),                       # the boundary of the town
    place(2, val="locality"),
    place(2, key="amenity", val="cafe"),
])
def test_not_a_duplicate(other):
    assert pairs(place(1), other) == []


def test_numbered_neighbourhoods_differ_in_any_script():
    ten, nine = place(1, "الينابيع 10", name_en="Springs 10"), place(2, "الينابيع ٩", name_en="Springs 9")
    assert pairs(ten, nine) == []
    assert pairs(ten, place(3, "الينابيع ١٠", name_en="Springs 10")) == [(1, "n3")]


def test_the_place_without_an_item_comes_first():
    [f] = duplicate_places([place(1, qid="Q1"), place(2)])
    assert (f["osm_id"], f["qid"]) == (2, "")
    assert "Only n1 is linked to an item: Q1" in f["reasons"]
    [f] = duplicate_places([place(1, qid="Q1"), place(2, qid="Q2")])
    assert "The two are linked to different items: Q1 and Q2" in f["reasons"]
    assert pairs(place(1, qid="Q1"), place(2, qid="Q1")) == []  # already a conflict


def test_an_element_is_reported_once():
    found = pairs(place(1), place(2), place(3))
    assert len(found) == len({oid for oid, _ in found}) == 3


def boundary(name="محافظة الأفلاج", level="6", **tags):
    return {"osm_id": 9, "qid": "Q5", "name": name, "name_ar": "", "name_en": "",
            "tags": {"boundary": "administrative", "admin_level": level, **tags}}


def test_a_label_gets_the_item_of_its_boundary():
    f = label_link(boundary(), place(1, "الافلاج", val="governorate"), {"qid": "Q5"})
    assert (f["subkind"], f["osm_id"], f["qid"]) == ("label_link", 1, "Q5")
    assert f["suggested_fix"]["tags"] == {"wikidata": "Q5"}


@pytest.mark.parametrize("rel, node", [
    (boundary(), None),
    (boundary(), place(1, "الافلاج", val="town")),                # the town of a governorate has its own item
    (boundary(), place(1, "ليلى", val="governorate")),
    (boundary(), place(1, "الافلاج", val="governorate", qid="Q6")),
    (boundary(boundary="protected_area"), place(1, "الافلاج", val="governorate")),
])
def test_other_labels_get_nothing(rel, node):
    assert label_link(rel, node, {}) is None


def test_a_neighbourhood_boundary_labels_its_neighbourhood():
    assert label_link(boundary("حي البلد", "10"), place(1, "البلد", val="neighbourhood"), {})
