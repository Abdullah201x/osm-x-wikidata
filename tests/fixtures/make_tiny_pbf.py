"""Build tests/fixtures/tiny_gcc.osm.pbf, a few-KB PBF that exercises Rust/Python extractor parity.

Run: python tests/fixtures/make_tiny_pbf.py   (the .pbf is committed; rerun only to change it)
"""
import os
import osmium
from osmium.osm.mutable import Node, Way, Relation

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "tiny_gcc.osm.pbf")


def build(path: str = OUT) -> None:
    if os.path.exists(path):
        os.remove(path)
    w = osmium.SimpleWriter(path)
    try:
        # Linked node with Arabic/English names and an extra tag with non-ASCII value
        w.add_node(Node(id=1, location=(46.6753, 24.7136), tags={
            "name": "برج المملكة", "name:ar": "برج المملكة", "name:en": "Kingdom Centre",
            "wikidata": "Q1228495", "building": "commercial", "tourism": "attraction"}))
        # Malformed QID is still kept for QA
        w.add_node(Node(id=2, location=(55.2708, 25.2048), tags={"name": "Bad QID", "wikidata": "not-a-qid", "amenity": "cafe"}))
        # Candidate POI (no wikidata)
        w.add_node(Node(id=3, location=(50.5860, 26.2285), tags={"name": "Cafe", "name:en": "Cafe", "amenity": "cafe", "shop": "bakery",
            "wikipedia:ar": "مقهى", "contact:website": "https://cafe.example/"}))
        # Untagged node (way vertex) and tagged-but-irrelevant node: both dropped as rows
        w.add_node(Node(id=10, location=(51.5310, 25.2854)))
        w.add_node(Node(id=11, location=(51.5320, 25.2854)))
        w.add_node(Node(id=12, location=(51.5320, 25.2864)))
        w.add_node(Node(id=13, location=(51.5310, 25.2864)))
        w.add_node(Node(id=20, location=(55.0, 30.0), tags={"note": "irrelevant tag only"}))
        # Outside the GCC bbox: must be dropped
        w.add_node(Node(id=30, location=(2.35, 48.85), tags={"name": "Paris", "amenity": "cafe", "wikidata": "Q90"}))
        # Closed way with centroid, wikidata, and a duplicate-looking tag set
        w.add_way(Way(id=100, nodes=[10, 11, 12, 13, 10], tags={
            "name": "Museum of Qatar", "name:ar": "متحف قطر", "wikidata": "Q4533", "tourism": "museum", "building": "yes"}))
        # Way referencing a node missing from the file: centroid from the nodes that exist
        w.add_way(Way(id=101, nodes=[10, 11, 999], tags={"name": "Partial way", "amenity": "school"}))
        # Way with no resolvable nodes: dropped
        w.add_way(Way(id=102, nodes=[998, 999], tags={"name": "Ghost way", "amenity": "school"}))
        # Relation with wikidata and members (incl. role text)
        w.add_relation(Relation(id=200, members=[("n", 1, "label"), ("w", 100, "outer"), ("n", 3, "")], tags={
            "name": "Test relation", "name:en": "Test relation", "wikidata": "Q777", "boundary": "administrative", "type": "boundary"}))
        # Relation without wikidata: dropped
        w.add_relation(Relation(id=201, members=[("n", 3, "")], tags={"name": "No wd", "type": "route"}))
    finally:
        w.close()


if __name__ == "__main__":
    build()
    print(f"wrote {OUT} ({os.path.getsize(OUT)} bytes)")
