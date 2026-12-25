"""
Unit Tests for GCC Country Boundary Matcher and Spatial Waterfall.
"""

from pipeline.country_boundaries import extract_and_cache_gcc_boundaries, get_country_matcher

def test_gcc_country_point_containment():
    m = get_country_matcher()
    test_cases = [
        ("Riyadh", 24.7136, 46.6753, "SA"),
        ("Jeddah", 21.5433, 39.1728, "SA"),
        ("Dubai", 25.2048, 55.2708, "AE"),
        ("Abu Dhabi", 24.4539, 54.3773, "AE"),
        ("Kuwait City", 29.3759, 47.9774, "KW"),
        ("Doha", 25.2854, 51.5310, "QA"),
        ("Manama", 26.2285, 50.5860, "BH"),
        ("Muscat", 23.5880, 58.3829, "OM"),
        ("Salalah", 17.0151, 54.0924, "OM"),
        ("Amman (Jordan outside GCC)", 31.9454, 35.9284, None),
        ("Baghdad (Iraq outside GCC)", 33.3152, 44.3661, None),
    ]
    for name, lat, lon, expected in test_cases:
        res = m.match_point(lat, lon)
        assert res == expected, f"{name}: expected {expected}, got {res}"

def test_waterfall_country_resolution():
    m = get_country_matcher()

    # Tier 1: coordinates
    assert m.resolve_country(24.7136, 46.6753) == "SA"

    # Tier 2: (0, 0) coords but has ISO tag
    assert m.resolve_country(0.0, 0.0, osm_tags={"ISO3166-1": "AE"}) == "AE"
    assert m.resolve_country(0.0, 0.0, osm_tags={"addr:country": "kw"}) == "KW"

    # Tier 3: (0, 0) coords, no tags, but Wikidata P17
    assert m.resolve_country(0.0, 0.0, wd_item={"p17": ["Q851"]}) == "SA"
    assert m.resolve_country(0.0, 0.0, wd_item={"lat": 26.05, "lon": 50.55}) == "BH"


def test_boundaries_uses_osm_pbf_env_cache_hit(tmp_path, monkeypatch):
    import os
    import pipeline.country_boundaries as cb

    pbf = tmp_path / "gcc.osm.pbf"
    pbf.write_bytes(b"stub")
    geojson = tmp_path / "gcc_boundaries.geojson"
    geojson.write_text('{"type":"FeatureCollection","features":[]}', encoding="utf-8")

    # Make geojson mtime >= pbf mtime so extraction returns the cached geojson path
    os.utime(pbf, (1000, 1000))
    os.utime(geojson, (2000, 2000))
    monkeypatch.setenv("OSM_PBF", str(pbf))
    monkeypatch.setattr(cb, "BOUNDARIES_GEOJSON", str(geojson))

    assert extract_and_cache_gcc_boundaries() == str(geojson)


def _write_border_pbf(path, skip_ways=()):
    """UAE mainland (two ways) + an island, around Omani Madha, which itself surrounds Emirati Nahwa."""
    import osmium
    from osmium.osm.mutable import Node, Relation, Way
    from pipeline.config import GCC_COUNTRIES

    boxes = [(54, 23, 56.4, 26), (56.2, 25.2, 56.35, 25.35), (56.25, 25.25, 56.3, 25.3), (56, 17, 59.8, 22.9), (53, 24.5, 53.2, 24.7)]
    w = osmium.SimpleWriter(str(path))
    for i, (x0, y0, x1, y1) in enumerate(boxes):
        for j, loc in enumerate([(x0, y0), (x1, y0), (x1, y1), (x0, y1)], 1):
            w.add_node(Node(id=10 * i + j, location=loc))
    ways = {1: [1, 2, 3], 2: [3, 4, 1]}
    ways.update({i + 2: [10 * i + j for j in (1, 2, 3, 4, 1)] for i in range(1, 5)})
    for wid, nodes in ways.items():
        if wid not in skip_ways:
            w.add_way(Way(id=wid, nodes=nodes))
    rels = {
        "AE": [(1, "outer"), (2, "outer"), (3, "inner"), (4, "outer"), (6, "outer")],
        "OM": [(3, "outer"), (4, "inner"), (5, "outer")],
    }
    for cc in sorted(rels, key=lambda c: GCC_COUNTRIES[c]["relation_id"]):
        w.add_relation(Relation(id=GCC_COUNTRIES[cc]["relation_id"], members=[("w", i, role) for i, role in rels[cc]]))
    w.close()
    return str(path)


def test_enclaves_belong_to_their_own_country(tmp_path, monkeypatch):
    import pipeline.country_boundaries as cb

    monkeypatch.setattr(cb, "BOUNDARIES_GEOJSON", str(tmp_path / "b.geojson"))
    m = cb.CountryMatcher(extract_and_cache_gcc_boundaries(_write_border_pbf(tmp_path / "a.osm.pbf")))
    assert m.match_point(25.2, 55.27) == "AE"
    assert m.match_point(25.22, 56.22) == "OM"   # Madha
    assert m.match_point(25.28, 56.28) == "AE"   # Nahwa


def test_broken_border_keeps_the_previous_one(tmp_path, monkeypatch):
    import pipeline.country_boundaries as cb

    monkeypatch.setattr(cb, "BOUNDARIES_GEOJSON", str(tmp_path / "b.geojson"))
    broken = _write_border_pbf(tmp_path / "broken.osm.pbf", skip_ways=(2,))

    # No previous border: the country is left out, never reduced to its island
    m = cb.CountryMatcher(extract_and_cache_gcc_boundaries(broken, force=True))
    assert "AE" not in m.geoms and "OM" in m.geoms

    extract_and_cache_gcc_boundaries(_write_border_pbf(tmp_path / "ok.osm.pbf"), force=True)
    m = cb.CountryMatcher(extract_and_cache_gcc_boundaries(broken, force=True))
    assert m.match_point(25.2, 55.27) == "AE"
    assert m.match_point(25.22, 56.22) == "OM"

    # Neither gap may be papered over with a convex hull when no ring closes at all
    (tmp_path / "b.geojson").write_text("{truncated", encoding="utf-8")
    no_island = _write_border_pbf(tmp_path / "none.osm.pbf", skip_ways=(2, 4, 6))
    assert "AE" not in cb.CountryMatcher(extract_and_cache_gcc_boundaries(no_island, force=True)).geoms
