"""
"This suggestion is wrong" reports from mappers.

Writing needs an OSM login: one report per mapper and suggestion, kept with the numeric uid only.
Reading is public and aggregated, without uids, so the pipeline and the maintainer can use it.
"""

import logging
import os
import sqlite3
import time
from contextlib import closing
from typing import Any, Dict, List, Literal, Optional

from fastapi import APIRouter, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field

from app import config
from app.limiter import limiter
from app.routers._common import RE_QID
from app.routers.me import osm_identity

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/v1", tags=["feedback"])

# Candidates cannot be checked against the published data (the API does not load it), so cap one account.
MAX_REPORTS_PER_USER = 5000
MAX_LISTED = 5000

SCHEMA = """
CREATE TABLE IF NOT EXISTS reports (
    uid INTEGER NOT NULL,
    osm_type TEXT NOT NULL,
    osm_id INTEGER NOT NULL,
    qid TEXT NOT NULL,
    kind TEXT NOT NULL,
    reason TEXT NOT NULL,
    fix TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (uid, osm_type, osm_id, qid, kind)
)
"""


class FeedbackRequest(BaseModel):
    osm_type: Literal["n", "w", "r"]
    osm_id: int = Field(..., gt=0, lt=2**63)
    # Not always a QID: a broken tag's value is free text from OSM, and a place without an item has none
    qid: str = Field(..., max_length=255)
    kind: Literal["candidate", "missing_backlink", "broken_osm_tag", "conflict", "missing_tags", "no_item", "brand_tags", "place_issue"]
    reason: Literal["link_is_right", "wrong_fix", "not_same_place", "has_item", "not_notable", "other_brand", "other"]
    withdraw: bool = False


def _connect() -> sqlite3.Connection:
    if not config.FEEDBACK_DB or not os.path.isdir(os.path.dirname(config.FEEDBACK_DB)):
        raise sqlite3.OperationalError("feedback storage is not configured")
    conn = sqlite3.connect(config.FEEDBACK_DB, timeout=5)
    conn.execute(SCHEMA)
    return conn


async def _run(fn, *args):
    try:
        return await run_in_threadpool(fn, *args)
    except sqlite3.Error:
        logger.exception("Feedback storage failed")
        raise HTTPException(status_code=503, detail="Reports cannot be stored right now.", headers={"Retry-After": "60"})


def _save(uid: int, p: FeedbackRequest, fix: str) -> bool:
    """False when the account has reached its cap."""
    key = (uid, p.osm_type, p.osm_id, p.qid, p.kind)
    with closing(_connect()) as conn, conn:
        if p.withdraw:
            conn.execute("DELETE FROM reports WHERE uid=? AND osm_type=? AND osm_id=? AND qid=? AND kind=?", key)
            return True
        # Changing an existing report adds no row, so it is not counted against the cap
        others = conn.execute(
            "SELECT COUNT(*) FROM reports WHERE uid=? AND NOT (osm_type=? AND osm_id=? AND qid=? AND kind=?)", key
        ).fetchone()[0]
        if others >= MAX_REPORTS_PER_USER:
            return False
        conn.execute(
            "INSERT OR REPLACE INTO reports VALUES (?,?,?,?,?,?,?,?)",
            (*key, p.reason, fix, time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())),
        )
        return True


def _list() -> List[Dict[str, Any]]:
    with closing(_connect()) as conn:
        conn.row_factory = sqlite3.Row
        rows = conn.execute(
            """SELECT osm_type, osm_id, qid, kind, reason, fix, COUNT(*) AS mappers, MAX(created_at) AS last_at
               FROM reports GROUP BY osm_type, osm_id, qid, kind, reason, fix
               ORDER BY mappers DESC, last_at DESC LIMIT ?""",
            (MAX_LISTED,),
        ).fetchall()
    return [dict(r) for r in rows]


def _describe_fix(fix: Optional[Dict[str, Any]]) -> str:
    """What the mapper rejected; kept because the next data refresh may suggest something else.

    pipeline/rejections.py compares this text: keep the two in step."""
    fix = fix or {}
    tags = (f"{k}={v}" for k, v in (fix.get("tags") or {}).items())
    return " ".join(str(v) for v in (fix.get("action"), fix.get("to_tag") or fix.get("property"), fix.get("value"), *tags) if v)


@router.post("/feedback")
@limiter.limit("30/minute")
async def report_suggestion(request: Request, payload: FeedbackRequest):
    fix = ""
    if payload.kind == "candidate":
        if not RE_QID.match(payload.qid):
            raise HTTPException(status_code=400, detail="Invalid QID format.")
        fix = "link"
    elif not payload.withdraw:
        item = request.app.state.store.find_reverse(payload.osm_type, payload.osm_id, payload.qid, payload.kind)
        if item is None:
            raise HTTPException(status_code=404, detail="This suggestion is no longer in the published data.")
        fix = _describe_fix(item.get("suggested_fix"))

    ident = await osm_identity(request)
    if not await _run(_save, ident["uid"], payload, fix):
        raise HTTPException(status_code=403, detail="This account has reached its report limit.")
    return {"status": "withdrawn" if payload.withdraw else "saved"}


@router.get("/feedback")
@limiter.limit("30/minute")
async def list_reports(request: Request):
    return {"items": await _run(_list)}
