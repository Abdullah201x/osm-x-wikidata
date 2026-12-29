"""
Configuration for OSM x Wikidata Backend API (osmwd-api).
"""

import os

def resolve_data_dir() -> str:
    """
    Multi-tier discovery for datasets directory:
    1. Explicit OSMWD_DATA_DIR environment variable (if valid directory).
    2. Container path /app/data (where backend/Dockerfile copies datasets).
    3. Repository root data/ (local development).
    """
    env_dir = os.environ.get("OSMWD_DATA_DIR")
    if env_dir and os.path.isdir(env_dir):
        return env_dir

    # In Docker container: /app/app/config.py -> parent is /app -> /app/data
    container_candidate = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data")
    if os.path.isdir(container_candidate):
        return container_candidate

    # In local development: backend/app/config.py -> parent is backend -> root -> data/
    repo_candidate = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "data")
    if os.path.isdir(repo_candidate):
        return repo_candidate

    return env_dir or container_candidate

BASE_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DATA_DIR = resolve_data_dir()

# Maximum dataset freshness before health freshness alerts (default 50 hours: daily refresh + grace window)
MAX_DATASET_AGE_HOURS = float(os.environ.get("OSMWD_MAX_DATASET_AGE_HOURS", "50"))

# "production" hides the interactive API docs and the OpenAPI schema.
ENVIRONMENT = os.environ.get("OSMWD_ENV", "development").strip().lower()
IS_PRODUCTION = ENVIRONMENT == "production"

# Git commit the image was built from (set by deploy.yml); the deploy check compares it.
REVISION = os.environ.get("OSMWD_REVISION", "unknown")

# SQLite file for "this suggestion is wrong" reports, on a persistent volume. Unset: reports are refused.
FEEDBACK_DB = os.environ.get("OSMWD_FEEDBACK_DB", "")

DOMAIN = os.environ.get("OSMWD_DOMAIN", "https://wikidata.saudiosm.org")

ALLOWED_ORIGINS = [
    DOMAIN,
    "http://localhost:8000",
    "http://127.0.0.1:8000",
    "https://localhost:8000",
    "http://localhost:3000",
]

def get_import_allowlist() -> frozenset:
    """
    OSM numeric user ids allowed to see Wikidata -> OSM import tooling (missing items,
    new-node creation, JOSM presets, MapRoulette). Comma-separated OSMWD_IMPORT_ALLOWLIST;
    empty or unset means nobody. Read on every call so a redeploy is the only step to change it.
    Non-numeric entries are ignored (usernames are mutable; only the uid is trusted).
    """
    ids = set()
    for part in os.environ.get("OSMWD_IMPORT_ALLOWLIST", "").split(","):
        part = part.strip()
        if part.isdecimal():
            ids.add(int(part))
    return frozenset(ids)

USER_AGENT ="OSMxWikidataLinker/2.0 (+https://wikidata.saudiosm.org/)"

