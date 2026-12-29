"""
Reverse QA queue brand_tags: shops, restaurants, banks and other branches whose brand or operator is in the
Name Suggestion Index (pipeline/nsi.py), but whose brand:wikidata / operator:wikidata is missing or differs.
"""

import re
from typing import Any, Dict, Optional

from pipeline.nsi import Nsi


_RE_ARABIC = re.compile(r"[\u0600-\u06FF]")


def _brand_summary(qid: str, tags: Dict[str, str], family: str) -> Dict[str, Any]:
    """The finding's "wikidata" object: the brand's item, named as in the index."""
    name = tags.get(family) or tags.get("name", "")
    arabic = bool(_RE_ARABIC.search(name))
    return {"qid": qid, "name_ar": tags.get(f"{family}:ar") or (name if arabic else ""),
            "name_en": tags.get(f"{family}:en") or ("" if arabic else name)}


def brand_finding(osm_summary: Dict[str, Any], tags: Dict[str, str], country: str, nsi: Nsi) -> Optional[Dict[str, Any]]:
    """`osm_summary`: the finding's "osm" object."""
    brand = nsi.find(tags, country)
    if not brand:
        return None
    current = tags.get(brand.key, "").strip()
    if brand.qid in (q.strip() for q in current.split(";")):
        return None
    if current and not brand.whole_name:
        return None  # "The Coffee Club" is not a branch of "The Coffee"
    reasons = [f"The Name Suggestion Index lists this name as {brand.name}"]
    if not brand.whole_name:
        reasons.append("Only the first words of the name are the brand")
    family = brand.key.split(":")[0]
    if current:
        replaced = nsi.replacements.get(current, {}).get("wikidata") == brand.qid
        subkind = "other_brand"
        reasons.append(f"The current {brand.key} is {current}")
        if replaced:
            reasons.append("The index has replaced the current item")
        fix = {"target": "osm", "action": "replace_tag", "tag": brand.key, "value": brand.qid} if replaced else {
            "target": "review", "action": "review", "tag": brand.key, "value": brand.qid}
    else:
        # Only who runs the place. The other tags NSI has (name, cuisine, ...) depend on the branch.
        subkind = "missing_brand"
        fix = {"target": "osm", "action": "add_tags", "tag": brand.key, "value": brand.qid, "tags": {
            k: v for k, v in brand.tags.items() if (k == family or k.startswith(f"{family}:")) and not tags.get(k)}}
    return {
        "osm_type": osm_summary["type"], "osm_id": osm_summary["id"], "qid": current or brand.qid,
        "kind": "brand_tags", "subkind": subkind, "confidence": 0.9 if brand.whole_name else 0.7,
        "reasons": reasons, "suggested_fix": fix, "osm": osm_summary, "wikidata": _brand_summary(brand.qid, brand.tags, family),
    }
