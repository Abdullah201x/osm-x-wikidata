"""
Lightweight Arabic search normalization for osmwd-api Reverse QA queries.
Zero external dependencies; mirrors pipeline/arabic_normalizer.py basics.
"""

import re
import unicodedata

_RE_TASHKEEL = re.compile(r"[\u064B-\u065F\u0670]")
_RE_TATWEEL = re.compile(r"\u0640")
_RE_ALEF = re.compile(r"[أإآٱ]")
_RE_MULTI_SPACE = re.compile(r"\s+")

_SYNONYMS = {
    "جامع": "مسجد",
    "الجامع": "المسجد",
    "مشفي": "مستشفي",
    "المشفي": "المستشفي",
}


def normalize_arabic_search(text: str) -> str:
    """Normalize Arabic text for tolerant substring search."""
    if not text:
        return ""
    s = unicodedata.normalize("NFKD", str(text))
    s = _RE_TASHKEEL.sub("", s)
    s = _RE_TATWEEL.sub("", s)
    s = _RE_ALEF.sub("ا", s)
    s = s.replace("ة", "ه").replace("ى", "ي").replace("ؤ", "و").replace("ئ", "ي")
    s = _RE_MULTI_SPACE.sub(" ", s).strip().lower()
    if not s:
        return ""
    words = [_SYNONYMS.get(w, w) for w in s.split(" ")]
    return " ".join(words)
