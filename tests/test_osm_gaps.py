"""Names an element lacks and places without an item (pipeline/osm_gaps.py)."""

import pytest

from pipeline.osm_gaps import ItemIndex, drop_known_names, missing_tags, no_item_findings

ITEM = {"name_ar": "الزلاق", "name_en": "Zallaq"}


@pytest.mark.parametrize("tags, expected", [
    ({"name": "الزلاق"}, {"name:ar": "الزلاق", "name:en": "Zallaq"}),
    ({"name": "Zallaq"}, {"name:ar": "الزلاق", "name:en": "Zallaq"}),
    ({"name": "الزلاق", "name:ar": "الزلاق", "name:en": "Az Zallaq"}, {}),
    ({"name": "المنامة"}, {}),  # another name: the item's other names may not fit either
])
def test_missing_tags(tags, expected):
    assert missing_tags(tags, ITEM) == expected


def test_one_shared_word_is_not_the_same_name():
    fort = {"name_ar": "قلعة البحرين", "name_en": "Qal'at al-Bahrain"}
    for key in ("name", "name:en"):
        assert missing_tags({key: "Kingdom of Bahrain for Culture and National Heritage"}, fort) == {}
    assert missing_tags({"name:en": "Qal'at al-Bahrain"}, fort) == {"name:ar": "قلعة البحرين"}


def test_labels_with_a_qualifier_are_not_names():
    assert missing_tags({"name": "سار"}, {"name_ar": "سار (البحرين)", "name_en": "Sār (Bahrain)"}) == {}


def place(oid, ar="الزلاق", en="Zallaq", lat=26.0, key="place", val="village"):
    return ("n", oid, lat, 50.5, ar, "", en, key, val)


def test_a_place_without_an_item_is_offered_for_creation():
    [finding] = no_item_findings([place(1)], ItemIndex([]), set())
    assert finding["qid"] == "" and finding["wikidata"] is None
    # The published finding holds no ready-made statement: OSM data may not go to Wikidata
    assert finding["suggested_fix"] == {"target": "wikidata", "action": "create_item"}


@pytest.mark.parametrize("elements, items, skip", [
    ([place(1)], [(26.01, 50.5, "", "Zallak")], set()),          # a similar item nearby
    ([place(1)], [(None, None, "الزلاق", "")], set()),           # the item has no coordinates
    ([place(1)], [], {"n1"}),                                    # already suggested for an item
    ([place(1), place(2, lat=26.01)], [], set()),                # two elements of one place
    ([place(1, en="")], [], set()),
    ([place(1, en="Z\u0327ahr")], [], set()),
    ([place(1, val="hamlet")], [], set()),
    ([place(1, "مدرسة النور", "Al Noor School", key="amenity", val="university")], [], set()),
    ([place(1, "مبنى 471", "Building 471", key="amenity", val="university")], [], set()),
])
def test_places_that_are_not_offered(elements, items, skip):
    assert no_item_findings(elements, ItemIndex(items), skip) == []


def test_an_element_whose_arabic_names_contradict_is_not_offered():
    odd = ("n", 1, 26.0, 50.5, "أرديت", "سيح مل رخيوت", "Sih Mall Rakhyut", "place", "village")
    assert no_item_findings([odd], ItemIndex([]), set()) == []


def test_the_same_name_far_away_is_another_place():
    assert len(no_item_findings([place(1)], ItemIndex([(25.5, 50.5, "الزلاق", "Zallaq")]), set())) == 1


@pytest.mark.parametrize("coords, village, museum", [
    ("Point(50.5 26.1)", 0, 0),
    ("Point(50.5 25.0)", 1, 0),   # villages may share a name, museums do not
    (None, 0, 0),
])
def test_a_name_wikidata_already_has_is_not_offered(coords, village, museum):
    row = {"name": {"value": "الزلاق"}, **({"coords": {"value": coords}} if coords else {})}
    for kind, left in ((("place", "village"), village), (("tourism", "museum"), museum)):
        found = no_item_findings([place(1, key=kind[0], val=kind[1])], ItemIndex([]), set())
        assert len(drop_known_names(found, "Q398", lambda q: [row])) == left
        assert len(drop_known_names(found, "Q398", lambda q: [])) == 1
        assert drop_known_names(found, "Q398", lambda q: None) == []
