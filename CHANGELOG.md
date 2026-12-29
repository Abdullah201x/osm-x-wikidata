# Changelog

All notable changes to the **OpenStreetMap × Wikidata GCC Conflation & Reverse QA Workbench** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

### Fixed: wrong conflicts, low scores and editor links (2026-12-29)
- Segments of one road or river, and the members of a relation, are no longer reported as conflicts when Wikidata names another segment.
- An OSM `name` in Latin script counts as the English name when `name:en` is missing. It was treated as Arabic, which lowered the score of correct links and raised false "lacks Arabic label" notes.
- Shortcut `T` no longer sends a brand's item to JOSM as `wikidata=*`.
- JOSM and iD open the element itself when its position is unknown.
- "Verify live" recognises the item in a tag that lists several QIDs.
- The photo preview links to the right Commons page when the file name contains `#`, `%` or `?`.
- A mapper at the report limit can still change an existing report.

### Added: brands and duplicate places (2026-12-29)
- New optional queue "Brands without a link": shops, restaurants, banks, fuel stations and other branches whose brand or operator is in the [Name Suggestion Index](https://github.com/osmlab/name-suggestion-index) (NSI), but whose `brand:wikidata` or `operator:wikidata` is missing or differs. The matcher is a port of the one in iD and gives the same answers. One button adds the missing brand tags after a preview; a differing brand is only shown.
- New optional queue "Duplicate places and unlinked labels": two settlements with one name within 500 m, and boundary labels that lack the boundary's `wikidata`.
- A brand's item in `wikidata=*` is now recognised through NSI too, whatever its class on Wikidata.
- `pipeline/nsi_index.json` holds the NSI entries for the six countries. Refresh it with `bun tools/build_nsi_index.ts`.

### Added: more ways to link (2026-12-29)
- Candidates no longer depend on distance and name alone. An OSM element that shares the item's Wikipedia article or website, or that the item names by its OSM id, is suggested directly. The place panel says which evidence was used.
- Wikidata items without coordinates are matched too: by the evidence above, or for settlements by a name that is unique in their region. They appear only when an OSM element was found, at its position.
- Reverse QA has two new optional queues. "Names missing in OSM" shows the linked item's name as a hint to check on a sign or in another allowed source; no button copies it. "Places without a Wikidata item" searches Wikidata live and opens a blank item.
- A suggestion that two mappers marked as wrong is no longer published.

### Removed: copying coordinates from OSM to Wikidata (2026-12-29)
- The two buttons that added an element's coordinates (P625) to its Wikidata item are gone. OSM's licence (ODbL) requires attribution and share-alike, which Wikidata's CC0 cannot carry. A missing position is now only noted.
- For places already in OSM, the tag proposal holds only `wikidata=*`. Names and other values from Wikidata need a source check first.
- A region (P131) that a mapper picks no longer cites OSM as its source.
- `docs/OSM_IMPORT_GUIDELINES.md` no longer says that CC0 alone makes Wikidata data fit for OSM.

### Added: mark a suggestion as wrong (2026-12-29)
- Reverse QA findings and link candidates have an "Is this suggestion wrong?" panel. A mapper logged in to OSM picks a reason; the report is saved and the suggestion leaves their list, with an undo. A rejected candidate also leaves the upload batch.
- `POST /api/v1/feedback` stores one report per mapper and suggestion. `GET /api/v1/feedback` lists the totals without user ids. Reports live in SQLite on the new `osmwd-feedback` volume; without it the API answers 503 and the page says that nothing was saved.

### Fixed: wrong Reverse QA suggestions (2026-12-29)
- Battlefields keep the link to their battle. The app suggested deleting it, because a battle is not a physical object. Other elements linked to an event go to manual review.
- Elements that wrongly share a region's QID go to manual review. The app suggested moving it to `is_in:wikidata`, a key nobody uses in OSM.
- A company's QID moves to `brand:wikidata` only on shops, banks, hotels and similar, and to `operator:wikidata` on industrial sites and car parks. Offices, districts and plain buildings go to manual review.
- A person's QID moves to `buried:wikidata` on tombs and graves, and to `subject:wikidata` on memorials and artworks.

### Added (2026-12-29)
- Page views are counted with the self-hosted Umami. The URL query and hash are never sent, because they carry OAuth codes and the selected place.

### Fixed (2026-12-29)
- The deploy check now waits for the deployed commit itself (`/revision.txt` and `revision` in `/api/healthz`). It compared only `index.html`, so data refreshes and backend changes passed before the new containers were live.
- Python dependencies are locked (`requirements.in` compiled to `requirements.txt`), and scikit-learn is pinned to the version that trained the matcher model.
- The daily data update replays its commit when `main` moved during the run instead of failing, and stops after 60 minutes.
- The data age is marked as stale after 50 hours, the same limit the API uses. The high-confidence back-link count is translated.

### Improved (2026-12-28)
- Replaced all 7 native `window.confirm()` prompts with an accessible, XSS-safe in-app `ConfirmDialog` (`role="alertdialog"`, `Escape` closes only the dialog without dismissing modals beneath it, `.btn-danger` styling for destructive actions).
- Added Arabic-normalized search to the Reverse QA backend (`backend/app/arabic.py`): queries now match across tashkeel, Alef variants, `ة`/`ه`, `ى`/`ي`, `جامع`/`مسجد`, and `مشفى`/`مستشفى`.
- Parallelized live Wikidata and OSM verification requests in `/api/v1/verify/{qid}` with `asyncio.gather()` to cut verification latency while preserving rate-limit and transient-error handling.
- Hardened production containers: added `persist_config off` and tab formatting to `deploy/Caddyfile.container` (eliminating read-only autosave errors and format warnings), removed test-only dependencies (`requests`, `respx`, `responses`) from `backend/requirements.txt`, and tightened the default `OSMWD_MAX_DATASET_AGE_HOURS` from 216h (weekly) to 50h (daily refresh + grace window).

### Fixed (2026-12-26)
- The daily update no longer fails when reverse QA issues are fixed upstream. The guard now checks how many tagged objects were audited and how many got no Wikidata answer.

### Fixed (2026-12-25)
- OSM edits check current tags before linking or repairing a place. Conflicting links and ambiguous duplicates require review.
- Wikidata edits check existing statements and use the current revision to guard against concurrent changes.
- Reverse QA recognizes redirects and isolates missing IDs. Failed lookups no longer count as evidence that an item was deleted.
- Improved Arabic search, batch uploads, exports, keyboard navigation and screen reader feedback.
- Restored reverse search rate limiting and added a CI check before automatic deployments.

### Fixed: places missing from the datasets (2026-12-25)
- Saudi mosques were fetched in unordered pages that overlapped, so each refresh missed a different few thousand. They are now split by the last digit of their QID, which returns every one exactly once and has no 75,000 ceiling.
- The Wikidata cache kept one country per item, so a retrain dropped border places from all but one of their countries. It now keeps every country, and older caches are converted on first use.
- Dataset rows are sorted by QID, so a daily update only changes the rows that really changed.

### Fixed: matcher confused stations with their stop points (2026-12-25)
- The candidate matcher had no rule for railway and metro stations, so a station scored the same as its `railway=stop` or platform. It now prefers the station element. Car parks and helipads no longer count as the place they are named after, and hotels no longer match cafés, banks or shops as the same type.
- Retraining had started to fail the 0.90 precision gate as more stations were mapped. Held-out averages over six samples of the 2026-12-10 data, compared with three samples before the change: precision@0.60 0.901 (was 0.878), recall 0.889 (0.870), top-1 picker precision 0.946 (0.920).
- The README quoted an in-sample ROC-AUC (0.996); it now gives the held-out figure.

### Added: worklist of missing Arabic articles (2026-12-25)
- "Arabic articles needed" lists the places in the chosen country that have an English Wikipedia article but no linked Arabic one. It follows the current search and filters.
- The "No Arabic article" filter shows only those places on the map and in the CSV export.
- Their place panel links to Wikipedia's Content Translation tool, with the English article and Arabic name filled in. Nothing is published from the app.

### Added: English Wikipedia articles (2026-12-25)
- The place panel links to the English article as well as the Arabic one, and "Has Wikipedia" counts both.
- Suggested tags use `wikipedia=en:<Title>` when a place has no Arabic article. An existing `wikipedia` tag in OSM is never replaced.
- CSV and MapRoulette exports include the English article URL.
- Datasets carry a `wikipedia_en` lookup (QID to title) beside the unchanged 15-field rows. It fills in at the next data refresh.

### Changed: road sign design (2026-12-24)
- New light look shared with saudiosm.org and its other tools: `css/signs.css` holds the shared signs, `css/style.css` is rewritten, and `DESIGN.md` describes the rules.
- The side panel and place panel sit beside the map instead of over it. The place panel appears only for a selected place and has a close button. On phones the map stays in view above the panel.
- The Wikidata ID and the OSM element are drawn as two route shields joined by a road: solid when linked, dashed when waiting, cut when broken.
- Clusters show the share of each status in a ring. Their colour used to depend only on size, in the same colours as the statuses.
- The status cards became one map key with counts for each workspace. The light base map is the default.
- Sign-in, editing, the import gate and the keyboard shortcuts work as before.

### Fixed (2026-12-24)
- Switching language with a Reverse QA item selected threw an error.
- A shared Reverse QA link with a filter highlighted "All" instead of that filter.
- Category names stayed Arabic in the English interface.
- Map markers have names for screen readers, and Arabic dates and counts use Western digits.
- `serve_ssl.py` refused connections when a browser loaded many files at once.

### Fixed: place photos (2026-12-24)
- Place photos did not load: Commons now redirects them to `thumb.wikimedia.org`, which the CSP `img-src` did not allow.

### Changed: open fonts (2026-12-24)
- Thmanyah is replaced by IBM Plex Sans Arabic (text), Overpass and Noto Kufi Arabic (headings), the fonts saudiosm.org uses. Thmanyah's licence does not allow hosting its font files.

### Changed: Rust PBF extractor hardening (2026-12-10)
- Rust scan is 8-15 s vs 114-126 s for pyosmium on the 277 MB GCC extract, with identical output. A larger SQLite cache cut the DB write from 8.5 s to 3.2 s.
- Fallback is safer: 30-minute subprocess timeout (`PBF_EXTRACTOR_RS_TIMEOUT`), undecodable output no longer crashes, and rows Rust committed before failing are cleared before the pyosmium rerun.
- `update_data.py` prints per-stage timings and stores them in `summary.json` as `timings_s`. With Rust, matching (52%) and reverse QA (40%) dominate a 278 s run.
- CI checks Rust/Python parity on a tiny committed fixture (`tests/fixtures/tiny_gcc.osm.pbf`) and that the hard-coded tag keys and bbox have not drifted. The scheduled data workflow builds the extractor and falls back to pyosmium if the build fails.

### Changed: UX audit against the cognitive UX playbook (2026-11-24)
- **Point of view:** `PRODUCT.md` ties each principle to a UX law. `DESIGN.md` is now the source of truth for tokens and icons, and `css/style.css` mirrors it.
- **Palette and icons:** status colours follow DESIGN.md as RGB-channel tokens. Neon tints and idle pulse animations are gone, and claim/repair buttons pass AA. About 250 emoji are replaced by one SVG stroke-icon sprite. This also fixed doubled glyphs such as "⚡ ⚡ Link Now". Reverse-QA kind pills use dots that match the map markers.
- **Honest feedback:** `js/notify.js` replaces all `alert()` calls. Errors persist and offer Retry. A failed Reverse QA load used to show an empty map, which read as "nothing to fix", and now says the load failed. A batch with failures is no longer headlined as a success.
- **Two workspaces:** Forward and Reverse QA each have one primary "Review next" action (`N`). It works before anything is selected and skips items that are already linked. Filters and exports sit behind remembered "Refine"/"Export" disclosures. The Wikidata login appears only in Reverse QA, with a hint about which account the workspace needs.
- **Language:** every UI string, attribute and confirm now goes through `translations.js` / `i18n()`, one language at a time. Country names and relative times use `Intl`.
- **Craft:** links are readable, targets are ≥ 32px (44px on touch), and the text floor is 11px. Low match confidence is now neutral rather than error-red. Phones are read-only (browse and inspect).
- **Known gaps (next pass):**
  - The forward inspector still shows about eight equally weighted action buttons, which should become one primary action plus a tools menu.
  - The History and About modals were not audited.
  - Login and destructive prompts still use the native `confirm()`.

### Added
- **CI-gated production deploys:** `.github/workflows/deploy.yml` redeploys the Coolify Service through the Coolify API after a green CI or data-refresh run on `main`. A `verify-live` job then confirms the site serves the new commit, data is fresh and the reverse API is populated.
- **`docker-build` CI job:** builds both images, runs `caddy validate`, and asserts the API image actually loads its datasets.
- **Import gate:** `GET /api/v1/me` verifies the OSM token server-side against `OSMWD_IMPORT_ALLOWLIST`. Only approved users load the full datasets and see missing items, new-node creation, JOSM presets and the MapRoulette export; everyone else gets `data/<cc>_linkable.json` (SA: 8.9 MB → 1.1 MB) and a short explanatory note.
- `pipeline/linkable.py`, `update_data.py --derive-linkable`, and validator checks (no status-0 items, consistent counts, size budget, not stale).
- **Modal accessibility:** `js/modal_a11y.js` moves focus into each dialog when it opens, keeps Tab inside the topmost one and restores focus to the opener on close. Dialogs now have `role="dialog"`, `aria-modal` and an accessible name; close buttons are labelled; the lightbox image alt follows its caption; the results count and loading indicator are live regions. CSS adds `:focus-visible` outlines and a `prefers-reduced-motion` block.
- `OSMWD_ENV=production` (set in `deploy/docker-compose.coolify.yml`) turns off `/api/docs` and `/api/openapi.json`.
- Tests: `tests/test_backend_errors.py` (upstream failures, 429s, input validation, search corpus) and `tests/js/modal_a11y.test.js`, `tests/js/live_verify.test.js`.

- **Tag-repair review dialog (reverse mode):** the OSM "Repair tag" button no longer uses a bare `confirm()`. It first reads the element's live version (one single-element GET) and shows a red/green diff of its current tags against the proposed change, with an editable changeset comment (255-character counter). If the live `wikidata` value no longer matches what the scan saw, the dialog explains the conflict and blocks publishing, and a repair that would change nothing is refused. Upload errors stay in the dialog so the mapper can retry. The upload keeps the previewed element version, so a concurrent edit gets a 409 from OSM instead of being overwritten. `OsmAuth.repairOsmTag` is now `previewOsmTagRepair()` + `applyOsmTagRepair()`, and repair changesets are tagged `isRepair` in local history. Tests: `tests/js/tag_repair.test.js`, `e2e/tag_repair.e2e.js` (stubbed OSM API).
- **History tabs and daily pace:** the History page has a third tab, **Reverse fixes**, for OSM tag repairs. Repairs no longer mix with the linking changesets, and records saved before this change are recognised by their default comment. A pace panel shows today's edits (OSM elements, Wikidata statements and batches) with a 7-day bar chart drawn as SVG from local history timestamps. It reminds you of the 25-item batch cap and suggests a pause above 100 edits in a day. Tests: `tests/js/history_manager.test.js`, plus a History check in `e2e/tag_repair.e2e.js`.
- **Shareable item links:** selecting an item now writes it to the URL (`#country=sa&qid=Q123`; reverse mode adds `&osm=n456`, because one QID can sit on several elements). A 🔗 button in the forward and reverse inspectors copies that link. Opening a shared link selects the item again. If the item isn't in the loaded dataset, the inspector explains why: anonymous visitors are told that items missing from OSM are only shown to approved importers. Switching country or mode clears the old selection, so the URL never points at an item from the previous view. Tests: `e2e/share_link.e2e.js`.
- **Progress over time:** each full pipeline run appends one row per country to `data/progress.json` (`date, cc, linked, candidates, missing_backlink, broken, conflict`). A same-day re-run replaces that day's row, at most 400 rows are kept, and the file is written one row per line for small git diffs. The About panel draws a per-country inline-SVG sparkline for linked features and for missing Wikidata back-links, with latest value and change (green when moving the right way). `pipeline/validate_data.py` validates the schema. The file was seeded from the 2026-11-01 data. New: `pipeline/progress.py` (`python -m pipeline.progress`), `js/progress_chart.js`, `tests/test_progress.py`, `tests/js/progress_chart.test.js`.
- **Honest ML matcher evaluation:** `pipeline/evaluate_matcher.py` cross-validates with GroupKFold by QID, so no item is scored by a model that trained on it. It reports ROC-AUC and precision/recall/F1 at the production threshold (0.60), plus the precision and recall of the top-1 candidate picker over each item's full production pool. Results are written to `data/matcher_metrics.json`. `validate_data.py` blocks a publish if precision at 0.60 falls below 0.90 or drops more than 3 points against the committed metrics.
- **Daily data refresh:** `update-data.yml` now runs daily at 04:00 UTC and has a `retrain` dispatch input (retrain, evaluate, re-match). Datasets are written one item per line (`pipeline/jsonio.py`; still plain JSON), so git stores only the real daily delta. `pipeline/publish_filter.py` drops dataset rewrites where only the timestamp changed; `summary.json`/`progress.json` are always committed, so freshness advances.

### Fixed
- **ML matcher training bias:** negatives were capped globally at 3× positives, so the first positives in grid order used up the whole budget, and the inner `break` only left one loop. Negatives also started at 10 m while positives could be closer, which taught the model "under 10 m = match". `build_training_pairs()` now samples up to 3 negatives per positive from the same 0–400 m range. One of them is a hard negative (an element tagged with a different QID that has a similar name) where one exists. Pairs below the production similarity pre-filter are skipped on both sides. The model was retrained on the 2026-11-01 ground truth (2,185 positives, 2,430 negatives). Held-out results on the same folds, new sampler vs old sampler:
  - ROC-AUC 0.959 vs 0.948;
  - precision@0.60 0.903 vs 0.818, recall 0.895 vs 0.962, F1 0.899 vs 0.884;
  - top-1 picker precision 0.962 vs 0.950, picker recall 0.795 vs 0.839.

  The new model proposes slightly fewer candidates, and more of them are right.
- **Inspector images were blocked by the CSP:** Wikidata P18 images arrive as `http://commons.wikimedia.org/...`, but `img-src` only allows https, so thumbnails never loaded. The frontend now upgrades Wikimedia image URLs to https (`commonsImageUrl` in `js/tools.js`), and the pipeline stores the https form from the next data refresh (`https_wikimedia` in `pipeline/wikidata_fetcher.py`).

### Changed
- **Strict style CSP:** `style-src` no longer allows `'unsafe-inline'`. All 47 inline `style="…"` strings in `index.html` and `js/` became CSS classes in `css/style.css`. Initially hidden elements are hidden by ID rules, and map marker colours come from status/kind classes. `tests/test_csp_inline.py` now fails on any `style="` and on `'unsafe-inline'` in `style-src`, and `e2e/csp_styles.e2e.js` renders the reverse inspector cards and map markers under the production CSP. Asset version bumped to `?v=16`.
- **Basemaps:** CARTO's raster tiles now return an "API key required" placeholder, which broke the "OSM Standard" button. Replaced with keyless Esri layers: Dark, Light, Streets, Topo and Satellite, with place-label overlays on Dark, Light and Satellite (labels sit in their own pane below markers). `[` / `]` cycles all five. CARTO is removed from the CSP and the e2e tile-host allowlist; `tile.openstreetmap.org` is still never contacted.
- `SECURITY.md` now documents that the OSM token is relayed once to OpenStreetMap by `/api/v1/me`.
- Asset version bumped to `?v=13`.
- Asset version bumped to `?v=14` (so browsers refetch the new basemap code); `js/pages_redirect.js` now carries the cache-bust token, which `tests/test_cache_bust.py` requires and CI had been failing on.
- **Backend hardening:** `/api/v1/edits/preview` and `/api/v1/verify` no longer return upstream exception text (it is logged instead), `preview` now maps upstream 429s to 503 + `Retry-After` and rejects non-200/non-JSON Wikidata responses with 502, and both routers share `app/routers/_common.py` and the app's single HTTP client (the unclosed fallback client is gone; a missing client is a 503).
- `osm_type` is validated (`node|way|relation|n|w|r`, case-insensitive) and `osm_id` must be positive, so junk values can no longer fill the verify cache and lock tables; short and long type spellings share one cache entry.
- `/api/v1/reverse` returns 400 for an unknown `kind` or a `bbox` without exactly four numbers (it was silently ignored), and `q` is capped at 100 characters. The search text per item is built once at dataset load instead of on every request, and the store logs through `logging` instead of `print`.
- CORS `allow_headers` narrowed from `*` to `Authorization, Content-Type`.

### Fixed
- **Direct OSM Tag Repair button in reverse mode:** Fixed uncaught `TypeError: OsmAuth.isAuthenticated is not a function` on clicking the orange repair button, added missing `fromTag` migration handling (e.g. migrating `wikidata` to `brand:wikidata`), standardized OSM API 0.6 element XML serialization, guaranteed changeset closure via `finally`, and recorded repairs in persistent history.
- Production was not redeploying on push (a Coolify Service has no git webhook), so the live site had none of the 2.1.0/2.2.0 changes. HANDOFF and runbooks now describe the real deploy path.

---

## [2.2.0] - 2026-11-01

### Added
- **Arabic Keyboard Layout Support:** Ported layout-independent `shortcutKey(e)` engine supporting Arabic layout keypresses (`؟`, `KeyB`, `KeyH`, `KeyJ`, `BracketRight`/`BracketLeft`).
- **Multi-Tier Container Resolution:** Self-healing dataset discovery in `backend/app/config.py` checking `OSMWD_DATA_DIR` &rarr; `/app/data` &rarr; local `data/`.
- **Engineering Excellence Tooling:** Added `ruff` static analysis, `pytest-cov` test coverage reports, and unified `pyproject.toml`.
- **Data Validation & Shrink Guard:** Added `pipeline/validate_data.py` blocking publish if any dataset shrinks >20% or violates the 15-element schema.
- **Atomic Data Writes:** Switched `update_data.py` and `reverse_matcher.py` to atomic writes (`.tmp` + `os.replace`).
- **Comprehensive Test Suite:** 126 offline Python tests (17 modules) and 242 Vitest frontend tests across 12 suites.
- **E2E Playwright Smoke Suite:** 66 tests (41 desktop + 25 mobile) enforcing production Caddy CSP locally.
- **Split CI Workflow:** 3-job GitHub Actions workflow (`python-tests`, `frontend`, `smoke`) with concurrency cancellation.
- **Security Headers:** Added `Strict-Transport-Security` and `Permissions-Policy` to `deploy/Caddyfile.container`.
- **Security Policy:** Added `SECURITY.md` defining vulnerability disclosure and client-side PKCE token guarantees.

### Changed
- Refactored 28 inline HTML styling attributes into clean CSS classes in `css/style.css`.
- Cleaned up unused imports across all Python pipeline and backend modules via Ruff.

---

## [2.1.0] - 2026-11-01

### Added
- Reverse QA anomaly datasets for all six GCC countries (`reverse_*.json`).
- `SlowAPIMiddleware` with per-route rate limits (20/min verify, 30/min preview).
- Strict 16 KB request body cap middleware on POST endpoints.
- Upstream 429 backoff and `Retry-After` propagation.
- Lag-aware authenticated Wikidata writes (`maxlag=5`, `baserevid`).
- Comprehensive operations runbook and verify block in `HANDOFF.md`.

### Fixed
- Replaced naive cache flush with bounded `OrderedDict` LRU cache.
- Added `redirects=yes` on edit preview to prevent editing redirected Wikidata entities.
- Replaced inline `onclick` handlers in batch manager with `addEventListener`.

---

## [2.0.0] - 2026-10-29

### Added
- Dual-mode architecture: Forward Conflation + Reverse QA Workbench.
- Dedicated FastAPI backend service (`osmwd-api`) in Docker with health & freshness endpoints.
- Full Wikidata OAuth 2.0 PKCE authentication flow with in-app statement authoring.
- Self-hosted vendor assets (Leaflet, MarkerCluster) behind Caddy reverse proxy container.
- MapRoulette, JOSM XML Presets, and QuickStatements v2 batch export centers.

---

## [1.0.0] - 2026-10-01

### Added
- Initial release of OpenStreetMap × Wikidata GCC Conflation Workbench.
- Forward conflation pipeline linking Wikidata items to GCC OpenStreetMap features.
- High-speed PBF POI extraction using `pyosmium`.
- Machine-learning matching heuristics using composite Arabic/English name normalization.
- Bilingual interface (Arabic / English) with interactive map clustering.
