"""
Health Check and Freshness Monitoring Endpoints for UptimeRobot.
Both declare methods=["GET", "HEAD"].
"""

from datetime import datetime, timezone
from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from app.config import MAX_DATASET_AGE_HOURS, REVISION
from app.limiter import limiter

router = APIRouter(tags=["health"])


def parse_summary_timestamp(value: str) -> datetime:
    """
    Parse summary.json `updated_at` as an aware UTC datetime.
    Accepts the current "2026-10-29T20:51:55Z" and the legacy
    "2026-10-29 20:51:55" (both are UTC; the legacy form carried no marker).
    """
    dt = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt

@router.api_route("/api/healthz", methods=["GET", "HEAD"])
@limiter.exempt
def healthz():
    return {"status": "ok", "revision": REVISION}

@router.api_route("/api/healthz/freshness", methods=["GET", "HEAD"])
@limiter.exempt
def freshness(request: Request):
    """
    Returns 200 when dataset is fresh, 503 when older than MAX_DATASET_AGE_HOURS (default 50h),
    alerting external monitors if the daily GitHub Action pipeline fails silently.
    """
    store = getattr(request.app.state, "store", None)
    if not store or not store.summary:
        return JSONResponse(status_code=503, content={"status": "stale", "detail": "Dataset store not loaded."})

    updated_at_str = store.summary.get("updated_at")
    if not updated_at_str:
        return JSONResponse(status_code=503, content={"status": "stale", "detail": "No updated_at timestamp in summary."})

    try:
        dt = parse_summary_timestamp(updated_at_str)

        now = datetime.now(timezone.utc)
        age_hours = (now - dt).total_seconds() / 3600.0
        fresh = age_hours <= MAX_DATASET_AGE_HOURS

        return JSONResponse(
            status_code=200 if fresh else 503,
            content={
                "status": "ok" if fresh else "stale",
                "updated_at": updated_at_str,
                "age_hours": round(age_hours, 1),
                "max_allowed_age_hours": MAX_DATASET_AGE_HOURS
            }
        )
    except Exception as e:
        return JSONResponse(status_code=503, content={"status": "error", "detail": f"Could not parse timestamp: {e}"})

