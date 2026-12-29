"""
Finds the brand or operator of an OSM element in the Name Suggestion Index (NSI).

Python port of the matcher that iD uses for its brand suggestions; keep in step with
  name-suggestion-index  lib/simplify.ts, lib/matcher.ts
  iD                     modules/services/nsi.ts (_upgradeTags and its helpers)
`python tools/nsi_parity.py` compares it with NSI's own matcher.

pipeline/nsi_index.json holds the brands and operators that are valid in a GCC country. Refresh it with
`bun tools/build_nsi_index.ts`. NSI is BSD licensed (see "meta" in the index), so its values may go into OSM.
"""

import json
import os
import re
from functools import lru_cache
from typing import Any, Dict, List, NamedTuple, Optional, Tuple

INDEX_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "nsi_index.json")

# NSI's patterns are JavaScript: \w, \d and \b know only ASCII there, but every script in Python.
_W = "A-Za-z0-9_"


def js_regex(pattern: str, flags: int = re.IGNORECASE) -> "re.Pattern[str]":
    out = []
    in_class = False
    i = 0
    while i < len(pattern):
        ch = pattern[i]
        if ch == "\\" and i + 1 < len(pattern):
            nxt = pattern[i + 1]
            if in_class:
                rep = {"w": _W, "d": "0-9"}.get(nxt)
            else:
                rep = {
                    "w": f"[{_W}]",
                    "W": f"[^{_W}]",
                    "d": "[0-9]",
                    "D": "[^0-9]",
                    "b": f"(?:(?<=[{_W}])(?![{_W}])|(?<![{_W}])(?=[{_W}]))",
                    "B": f"(?:(?<=[{_W}])(?=[{_W}])|(?<![{_W}])(?![{_W}]))",
                }.get(nxt)
            out.append(rep if rep is not None else pattern[i:i + 2])
            i += 2
            continue
        if ch == "[" and not in_class:
            in_class = True
        elif ch == "]" and in_class:
            in_class = False
        out.append(ch)
        i += 1
    return re.compile("".join(out), flags)


_SIMPLIFY_PUNCT = re.compile(
    "[\\s\\-=_!\"#%'*{},.\\/:;?\\(\\)\\[\\]@\\\\$\\^*+<>«»~`’¡§¶·¿;·՚-՟։׀׃׆׳״؉؊،؍؛؞؟٪-٭۔܀-܍߷-߹࠰-࠾࡞।॥॰૰෴๏๚๛༄-༒༔྅࿐-࿔࿙࿚၊-၏჻፠-፨᙭᙮᛫-᛭᜵᜶។-៖៘-៚᠀-᠅᠇-᠊᥄᥅᨞᨟᪠-᪦᪨-᪭᭚-᭠᯼-᯿᰻-᰿᱾᱿᳀-᳇᳓ -⁯⳹-⳼⳾⳿⵰⸀-⹿、-〃〽・꓾꓿꘍-꘏꙳꙾꛲-꛷꡴-꡷꣎꣏꣸-꣺꤮꤯꥟꧁-꧍꧞꧟꩜-꩟꫞꫟꫰꫱꯫︐-︖︙︰﹅﹆﹉-﹌﹐-﹒﹔-﹗﹟-﹡﹨﹪﹫﻿！-＃％-＇＊，．／：；？＠＼｡､･]+"
)
_DOTTED_I = re.compile("(İ|i̇)", re.IGNORECASE)


def make_simplify(diacritics: Dict[str, str]):
    def simplify(s: Any) -> str:
        if not isinstance(s, str):
            return ""
        s = s.replace("&", "and")
        s = _DOTTED_I.sub("i", s)
        s = _SIMPLIFY_PUNCT.sub("", s).lower()
        # diacritics.remove(): only non-ASCII chars are looked up
        return "".join(diacritics.get(c, c) if ord(c) > 0x7E else c for c in s)
    return simplify


_SKIP_GENERIC_V = {
    "atm", "bicycle_parking", "car_sharing", "caravan_site", "charging_station", "dog_park",
    "parking", "phone", "playground", "post_box", "public_bookcase", "recycling", "vending_machine",
}
_INDEX_NOT_NAME = js_regex(r":(colou?r|type|forward|backward|left|right|etymology|pronunciation|signed|wikipedia)$")


class Matcher:
    """NSI's lib/matcher.ts, with a country code in place of a location."""

    def __init__(self, data: Dict[str, Any]):
        self.simplify = make_simplify(data["diacritics"])
        self.match_groups: Dict[str, List[str]] = data["matchGroups"]
        self.trees = data["trees"]
        self.generic_words = [js_regex(s) for s in data["genericWords"]]
        self.items: Dict[str, Dict[str, Any]] = {}
        self.match_index: Dict[str, Dict[str, Any]] = {}
        self._build(data["categories"])

    def _branch(self, kv: str) -> Dict[str, Any]:
        b = self.match_index.get(kv)
        if b is None:
            b = {"primary": {}, "alternate": {}, "excludeGeneric": {}, "excludeNamed": {}}
            self.match_index[kv] = b
        return b

    def _insert(self, which: str, kv: str, nsimple: str, item_id: str):
        if not nsimple:
            return
        leaf = self._branch(kv)[which].setdefault(nsimple, {})
        leaf[item_id] = True   # dict as an insertion-ordered set

    def _build(self, categories: Dict[str, Any]):
        for tkv, category in categories.items():
            t, k, v = tkv.split("/", 2)
            thiskv = f"{k}/{v}"
            tree = self.trees[t]
            branch = self._branch(thiskv)

            exclude = category["properties"].get("exclude") or {}
            for s in exclude.get("generic", []) or []:
                branch["excludeGeneric"][s] = js_regex(s)
            for s in exclude.get("named", []) or []:
                branch["excludeNamed"][s] = js_regex(s)
            exclude_regexes = list(branch["excludeGeneric"].values()) + list(branch["excludeNamed"].values())

            items = category.get("items") or []
            if not items:
                continue

            primary_name = js_regex(tree["nameTags"]["primary"])
            alternate_name = js_regex(tree["nameTags"]["alternate"])
            skip_generic_kv = (
                k == "landuse" or v in _SKIP_GENERIC_V
            )

            generic_kv = [f"{k}/yes", "building/yes"]
            match_group_kv = []
            for group in self.match_groups.values():
                if thiskv not in group:
                    continue
                for otherkv in group:
                    if otherkv == thiskv:
                        continue
                    if otherkv not in match_group_kv:
                        match_group_kv.append(otherkv)
                    gk = f"{otherkv.split('/', 1)[0]}/yes"
                    if gk not in generic_kv:
                        generic_kv.append(gk)

            for item in items:
                item_id = item.get("id")
                if not item_id:
                    continue
                item["tkv"] = tkv
                item["mainTag"] = tree["mainTag"]
                self.items[item_id] = item

                match_tags = [
                    mt for mt in (item.get("matchTags") or [])
                    if mt not in match_group_kv and mt != thiskv and mt not in generic_kv
                ]
                kv_tags = [thiskv] + match_tags
                if not skip_generic_kv:
                    kv_tags += generic_kv

                for osmkey, osmvalue in item["tags"].items():
                    if _INDEX_NOT_NAME.search(osmkey):
                        continue
                    if not osmvalue or any(r.search(osmvalue) for r in exclude_regexes):
                        continue
                    if primary_name.search(osmkey):
                        for kv in kv_tags:
                            self._insert("primary", kv, self.simplify(osmvalue), item_id)
                    elif alternate_name.search(osmkey):
                        for kv in kv_tags:
                            self._insert("alternate", kv, self.simplify(osmvalue), item_id)

                for match_name in item.get("matchNames") or []:
                    nsimple = self.simplify(match_name)
                    for kv in kv_tags:
                        b = self.match_index.get(kv)
                        in_primary = b is not None and item_id in b["primary"].get(nsimple, {})
                        in_alternate = b is not None and item_id in b["alternate"].get(nsimple, {})
                        if not in_primary and not in_alternate:
                            self._insert("alternate", kv, nsimple, item_id)

    def match(self, k: str, v: str, n: str, country: str) -> List[Dict[str, Any]]:
        nsimple = self.simplify(n)
        seen = set()
        results: List[Dict[str, Any]] = []

        def try_match(which: str, kv: str) -> bool:
            branch = self.match_index.get(kv)
            if not branch:
                return False
            if which == "exclude":
                for kind in ("excludeNamed", "excludeGeneric"):
                    if any(regex.search(n) for regex in branch[kind].values()):
                        results.append({"match": kind, "kv": kv})
                        break
                return False
            hits = [i for i in branch[which].get(nsimple, ()) if country in self.items[i]["countries"]]
            hits.sort(key=lambda i: self.items[i]["area"] or float("inf"))  # the most local brand first
            for item_id in hits:
                if item_id not in seen:
                    seen.add(item_id)
                    results.append({"match": which, "itemID": item_id, "kv": kv})
            return bool(hits)

        def gather(which: str):
            kv = f"{k}/{v}"
            if try_match(which, kv):
                return
            for group in self.match_groups.values():
                if kv not in group:
                    continue
                for otherkv in group:
                    if otherkv == kv:
                        continue
                    if try_match(which, otherkv):
                        return
            if which == "exclude":
                for regex in self.generic_words:
                    if regex.search(n):
                        results.append({"match": "excludeGeneric"})
                        return

        gather("primary")
        gather("alternate")
        if results:
            return results
        gather("exclude")
        return results


# iD's modules/services/nsi.ts --------------------------------------------------------------------------
_NAMES = {
    "brands": (js_regex(r"^(name|name:\w+)$"),
               js_regex(r"^(brand|brand:\w+|operator|operator:\w+|\w+_name|\w+_name:\w+)")),
    "operators": (js_regex(r"^(name|name:\w+|operator|operator:\w+)$"),
                  js_regex(r"^(brand|brand:\w+|\w+_name|\w+_name:\w+)")),
}
_NOT_NAMES = js_regex(r":(colou?r|type|forward|backward|left|right|etymology|pronunciation|wikipedia)$")
_NOT_BRANCHES = js_regex(r"(coop|express|wireless|factory|outlet)")
_NAME_SPLIT = re.compile(r"[\s\-/,.]")


def _name_starts(name: str) -> List[Tuple[str, str]]:
    """(first words, rest) of a name, longest first: "Starbucks Olaya", "Starbucks"."""
    parts = _NAME_SPLIT.split(name)
    return [(" ".join(parts[:i]), " ".join(parts[i:])) for i in range(len(parts), 0, -1)]


class Brand(NamedTuple):
    key: str              # brand:wikidata or operator:wikidata
    qid: str
    name: str
    tags: Dict[str, str]  # everything NSI puts on such an element
    whole_name: bool      # False when only the first words of the name are the brand


class Nsi:
    def __init__(self, data: Dict[str, Any]):
        self.replacements: Dict[str, Dict[str, str]] = data["replacements"]
        self.matcher = Matcher(data)
        self.trees: Dict[str, str] = {}  # "shop/supermarket" -> "brands"
        self.kinds_of: Dict[str, Dict[str, str]] = {}  # qid -> "shop/supermarket" -> brand:wikidata
        for tkv in data["categories"]:
            tree, kv = tkv.split("/", 1)
            self.trees[kv] = tree
        for item in self.matcher.items.values():
            qid = item["tags"].get(item["mainTag"])
            if qid:
                self.kinds_of.setdefault(qid, {})[item["tkv"].split("/", 1)[1]] = item["mainTag"]

    def _kinds(self, tags: Dict[str, str]) -> List[str]:
        return [f"{k}/{v}" for k, v in tags.items() if f"{k}/{v}" in self.trees]

    def key_for(self, qid: str, tags: Dict[str, str]) -> Optional[str]:
        """The key for `qid` when it is the brand or operator of elements of this kind, not the element itself."""
        kinds = self.kinds_of.get(qid, {})
        for kv in self._kinds(tags):
            for other in [kv, *(o for group in self.matcher.match_groups.values() if kv in group for o in group)]:
                if other in kinds:
                    return kinds[other]
        return None

    def _names(self, tags: Dict[str, str], tree: str) -> Optional[List[str]]:
        """The names to try, in iD's order; None when a name holds a list."""
        primary, alternate = _NAMES[tree]
        first, second = [start for start, _ in _name_starts(tags["name"])] if tags.get("name") else [], []
        for key, value in tags.items():
            if not value or key == "old_name" or _NOT_NAMES.search(key):
                continue
            is_primary = primary.search(key)
            if not is_primary and not alternate.search(key):
                continue
            if ";" in value:
                return None
            (first if is_primary else second).append(value)
        second = [n for n in second if n not in first]
        return [n for names in (first, second) for n in sorted(dict.fromkeys(names), key=len, reverse=True)]

    def _is_hit(self, item_id: str, kinds: List[str], name: str, country: str) -> bool:
        return any(h.get("itemID") == item_id for kv in kinds for h in self.matcher.match(*kv.split("/", 1), name, country))

    def find(self, tags: Dict[str, str], country: str) -> Optional[Brand]:
        """The brand or operator that iD would suggest for these tags."""
        kinds = self._kinds(tags)
        names = self._names(tags, self.trees[kinds[0]]) if kinds else None
        for name in names or ():
            for kv in kinds:
                hits = self.matcher.match(*kv.split("/", 1), name, country)
                if not hits:
                    continue
                if hits[0]["match"] not in ("primary", "alternate"):
                    return None  # a generic word such as "Pharmacy"
                for hit in hits:
                    item = self.matcher.items[hit["itemID"]]
                    key, qid = item["mainTag"], item["tags"].get(item["mainTag"])
                    ruled_out = [q.strip() for q in tags.get(f"not:{key}", "").split(";")]
                    if not qid or qid in ruled_out or tags.get("office") and not item["tags"].get("office"):
                        continue
                    return self._checked(Brand(key, qid, item["displayName"], item["tags"], True), item["id"], tags, kinds, country)
        return None

    def _checked(self, brand: Brand, item_id: str, tags: Dict[str, str], kinds: List[str], country: str) -> Optional[Brand]:
        """The rest of a name is usually the branch ("Starbucks Olaya"), unless it is a brand too."""
        name = tags.get("name")
        if not name:
            return brand
        for start, rest in _name_starts(name):
            if self._is_hit(item_id, kinds, start, country):
                if not rest or _NOT_BRANCHES.search(rest):
                    return brand
                others = [h for kv in kinds for h in self.matcher.match(*kv.split("/", 1), rest, country)]
                if any(h["match"] in ("primary", "alternate") for h in others):
                    return None
                return brand._replace(whole_name=False)
        return brand


@lru_cache(maxsize=1)
def load_nsi() -> Nsi:
    with open(INDEX_PATH, encoding="utf-8") as f:
        return Nsi(json.load(f))
