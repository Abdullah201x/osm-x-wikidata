"""
Reverse QA Search and Filter Endpoint.
"""

from typing import Literal, Optional
from fastapi import APIRouter, Request, Query, HTTPException

from app.limiter import limiter
from app.store import KNOWN_KINDS

router = APIRouter(prefix="/api/v1", tags=["reverse"])

@router.get("/reverse")
@limiter.limit("120/minute")
def get_reverse_items(
    request: Request,
    cc: Literal["sa", "ae", "kw", "qa", "bh", "om"] = Query("sa", description="GCC Country Code (sa, ae, kw, qa, bh, om)"),
    kind: Optional[str] = Query(None, description="Comma-separated kinds: missing_backlink, broken_osm_tag, conflict, review_gap, missing_tags, no_item, brand_tags, place_issue"),
    subkind: Optional[str] = Query(None, description="Specific subkind filter"),
    min_confidence: Optional[float] = Query(None, ge=0.0, le=1.0, description="Minimum confidence threshold (0.0 to 1.0)"),
    q: Optional[str] = Query(None, max_length=100, description="Search query matching QID, OSM ID, or Arabic/English name"),
    bbox: Optional[str] = Query(None, description="Bounding box as minLon,minLat,maxLon,maxLat"),
    page: int = Query(1, ge=1, description="Page number"),
    page_size: int = Query(50, ge=1, le=200, description="Page size (max 200)")
):
    store = getattr(request.app.state, "store", None)
    if not store:
        raise HTTPException(status_code=500, detail="Dataset store not initialized.")

    kinds_list = [k.strip() for k in kind.split(",") if k.strip()] if kind else None

    if kinds_list and not set(kinds_list) <= KNOWN_KINDS:
        raise HTTPException(status_code=400, detail=f"Unknown kind. Expected a comma-separated subset of: {', '.join(sorted(KNOWN_KINDS))}.")

    bbox_list = None
    if bbox:
        try:
            parts = [float(x.strip()) for x in bbox.split(",")]
        except ValueError:
            parts = []
        if len(parts) != 4:
            raise HTTPException(status_code=400, detail="Invalid bbox format. Expected minLon,minLat,maxLon,maxLat as floats.")
        bbox_list = parts

    return store.query_reverse(
        country_code=cc,
        kinds=kinds_list,
        subkind=subkind,
        min_confidence=min_confidence,
        search_query=q,
        bbox=bbox_list,
        page=page,
        page_size=page_size
    )

