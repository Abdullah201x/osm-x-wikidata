/**
 * Core Application Controller for OSM x Wikidata GCC Linker.
 */

let currentLang = localStorage.getItem("osm_wd_lang") || "ar";
let currentCountry = localStorage.getItem("osm_wd_country") || "sa";
let loadedDataset = null;
let filteredItems = [];
let summaryData = null;
let selectedItem = null;
let selectedItemIndex = -1;
// The item "next"/"previous" continue from; kept after the inspector is closed.
let lastVisitedItem = null;

// Filter state
let activeStatusFilter = "all"; // "all", 0 (missing), 1 (candidate), 2 (linked)
let activeCategoryFilters = new Set([1, 2, 3, 4, 5, 6]);
let searchQuery = "";

// Quality Filter Chips
let filterHasWiki = false;
let filterMissingAr = false;
let filterHasPhoto = false;
let filterHideDemolished = true; // default true: hide demolished / destroyed
let filterHideMosques = false;
let filterHideLinked = false;

// Viewport Stats state
let viewportStatsEnabled = false;
let viewportTimer = null;

// Reverse QA Mode state: "forward" (Wikidata -> OSM) or "reverse" (OSM -> Wikidata)
let currentMode = "forward";
let loadedReverseDataset = null;
// Item requested by a shared link (#...&qid=Q123[&osm=n456]); applied once after the first data load.
let pendingDeepLink = null;
let filteredReverseItems = [];
let activeReverseKind = "all";
let activeReverseConfidence = new Set(["high", "medium"]);

// Top-level `let` bindings are not window properties; expose live getters for the other modules
Object.defineProperty(window, "currentLang", { get: () => currentLang });
Object.defineProperty(window, "currentCountry", { get: () => currentCountry });
Object.defineProperty(window, "currentMode", { get: () => currentMode });


// Arabic uses the short, everyday names; Intl gives the long official form ("المملكة العربية السعودية").
const COUNTRY_NAMES_AR = { SA: "السعودية", AE: "الإمارات", KW: "الكويت", QA: "قطر", OM: "عُمان", BH: "البحرين" };

/** Localised country name from its ISO code ("sa" -> "Saudi Arabia" / "السعودية"). */
function countryName(code) {
  const cc = String(code || "").toUpperCase();
  if (currentLang === "ar" && COUNTRY_NAMES_AR[cc]) return COUNTRY_NAMES_AR[cc];
  try {
    return new Intl.DisplayNames([currentLang], { type: "region" }).of(cc) || cc;
  } catch {
    return cc;
  }
}

/** Relabels the country <select> in the active language (the markup ships Arabic). */
function localizeCountryOptions() {
  document.querySelectorAll("#country-select option").forEach((opt) => {
    opt.textContent = `${countryName(opt.value)} (${opt.value.toUpperCase()})`;
  });
}

/** Toggle buttons say their state to screen readers too. */
function setPressed(btn, on) {
  btn.classList.toggle("active", on);
  btn.setAttribute("aria-pressed", String(on));
}

/** Readable text for the raw auth codes the OSM client throws. */
function osmErrorText(err) {
  const expired = err.message === "AUTH_EXPIRED" || err.message === "NOT_AUTHENTICATED";
  return expired ? i18n("tagRepairAuthExpired") : err.message;
}

/** Shows the loading overlay naming what is loading; returns the element for the caller's finally. */
function showLoading(code) {
  const el = document.getElementById("loading-indicator");
  if (!el) return null;
  const label = el.querySelector(".loading-indicator-label");
  if (label) label.textContent = i18n("loadingCountry", { country: countryName(code) });
  el.style.display = "flex";
  return el;
}

document.addEventListener("DOMContentLoaded", async () => {
  // Initialize UI language
  setLanguage(currentLang);

  // Initialize Map
  MapController.init();

  // Handle OAuth callback if returning from OSM or Wikidata login
  await OsmAuth.handleCallback();
  if (typeof WikidataAuth !== "undefined") {
    await WikidataAuth.handleCallback();
  }
  updateAuthUI();

  // Decide whether this OSM user may see import tooling BEFORE choosing which dataset to load
  await ImportAccess.check();
  ImportAccess.applyUI();

  // Load summary statistics
  await loadSummary();

  // Parse URL hash if present (e.g. #mode=reverse&country=bh&qid=Q12345)
  parseUrlHash();

  if (currentMode === "reverse") {
    // parseUrlHash() only recorded the requested mode; switchMode() is a no-op when
    // the mode already matches, so reset it to let the switch really apply the panels and data.
    currentMode = "forward";
    await switchMode("reverse");
  } else {
    // Load initial country
    await loadCountry(currentCountry);
  }
  applyPendingDeepLink();

  // Wire UI event listeners & keyboard shortcuts
  setupEventListeners();
  setupKeyboardShortcuts();
  setupRefinePanels();
  setupViewportStatsListener();

  // Initialize Batch Manager and History Manager
  if (typeof BatchManager !== "undefined") BatchManager.init();
  if (typeof HistoryManager !== "undefined") HistoryManager.init();

  setInterval(() => {
    if (!document.hidden) renderDataFreshness();
  }, 60000);
});

function formatDataRelativeAge(isoString, lang) {
  const ts = Date.parse(isoString);
  if (Number.isNaN(ts)) return { text: "–", status: "" };
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  const mins = Math.floor(diffSec / 60);
  const hours = Math.floor(diffSec / 3600);
  const days = Math.floor(diffSec / 86400);

  // Latin digits in Arabic too, matching every other number in the UI.
  const rtf = new Intl.RelativeTimeFormat(lang === "ar" ? "ar-u-nu-latn" : "en", { numeric: "auto", style: "narrow" });
  let text;
  if (mins < 1) text = rtf.format(0, "minute");
  else if (hours < 1) text = rtf.format(-mins, "minute");
  else if (days < 1) text = rtf.format(-hours, "hour");
  else text = rtf.format(-days, "day");

  // Same limit as OSMWD_MAX_DATASET_AGE_HOURS in backend/app/config.py (daily refresh + grace).
  return { text, status: hours >= 50 ? "stale" : "fresh" };
}

function renderDataFreshness() {
  const tagEl = document.getElementById("data-freshness-tag");
  const timeEl = document.getElementById("freshness-data-time");
  if (!tagEl || !timeEl || !summaryData || !summaryData.updated_at) return;

  const { text, status } = formatDataRelativeAge(summaryData.updated_at, currentLang);
  timeEl.dateTime = summaryData.updated_at;
  timeEl.textContent = text;
  tagEl.className = status ? `freshness-tag ${status}` : "freshness-tag";
  const pbf = summaryData.pbf_file ? ` (${summaryData.pbf_file})` : "";
  tagEl.title = i18n("datasetUpdatedTitle", { date: summaryData.updated_at, pbf });
}

async function loadSummary() {
  try {
    const res = await fetch("data/summary.json");
    if (res.ok) {
      summaryData = await res.json();
      if (typeof WikidataEdit !== "undefined" && summaryData.updated_at) {
        WikidataEdit.pruneOldResolved(summaryData.updated_at);
      }
      renderSummaryStats();
      renderDataFreshness();
    }
  } catch (e) {
    console.warn("Could not load summary.json:", e);
  }
}

function renderSummaryStats() {
  if (currentMode === "reverse") return renderReverseSummaryStats();
  if (!summaryData) return;
  const countryCounts = summaryData.countries[currentCountry.toUpperCase()]?.counts || summaryData;
  let total = countryCounts.total || countryCounts.total_items || 0;
  let missing = countryCounts.missing || countryCounts.total_missing || 0;
  let candidates = countryCounts.candidates || countryCounts.total_candidates || 0;
  let linked = countryCounts.linked || countryCounts.total_linked || 0;

  if (loadedDataset && loadedDataset.items) {
    const verifiedCache = LiveVerifier.getVerifiedCache();
    for (let it of loadedDataset.items) {
      const origStatus = it.originalStatus ?? it[4];
      if (origStatus !== 2 && verifiedCache[`Q${it[0]}`]) {
        linked++;
        if (origStatus === 1) {
          candidates = Math.max(0, candidates - 1);
        } else {
          missing = Math.max(0, missing - 1);
        }
      }
    }
  }

  if (!ImportAccess.canImport()) {
    // The public dataset has no missing items: do not advertise them in the totals either
    missing = 0;
    total = candidates + linked;
  }

  document.getElementById("stat-total-val").innerText = total.toLocaleString("en-US");
  document.getElementById("stat-missing-val").innerText = missing.toLocaleString("en-US");
  document.getElementById("stat-candidates-val").innerText = candidates.toLocaleString("en-US");
  document.getElementById("stat-linked-val").innerText = linked.toLocaleString("en-US");
  const share = total ? Math.round((linked / total) * 100) : 0;
  document.getElementById("linked-road")?.style.setProperty("--done", `${share}%`);
  const shareLabel = document.getElementById("linked-share-label");
  if (shareLabel) shareLabel.textContent = i18n("linkedShare", { n: share });

  if (viewportStatsEnabled) {
    scheduleViewportStats();
  }
}

let activeLoad;
function startLoad() {
  activeLoad?.abort();
  activeLoad = new AbortController();
  return activeLoad.signal;
}

async function fetchReversePages(country, signal) {
  const items = [];
  let counts, total;
  for (let page = 1; ; page++) {
    const res = await fetch(`/api/v1/reverse?cc=${country}&page_size=200&page=${page}`, { signal });
    if (!res.ok) throw new Error(`Reverse page ${page}: HTTP ${res.status}`);
    const batch = await res.json();
    signal.throwIfAborted();
    if (page === 1) {
      counts = { ...batch.counts_by_kind, ...batch.counts };
      total = batch.total;
    }
    if (batch.page !== page || !Number.isInteger(total) || batch.total !== total ||
        !Array.isArray(batch.items) || items.length + batch.items.length > total ||
        (!batch.items.length && items.length < total)) {
      throw new Error("Inconsistent reverse QA pages");
    }
    items.push(...batch.items);
    if (items.length === total) return { country: country.toUpperCase(), counts, items };
  }
}

/** Empties the map, lists and inspector, so nothing from the previous country or mode can be acted on. */
function dropLoadedItems() {
  loadedDataset = window.loadedDataset = { items: [] };
  loadedReverseDataset = window.loadedReverseDataset = { counts: {}, items: [] };
  closeInspector();
  if (currentMode === "reverse") applyReverseFilters();
  else applyFilters();
}

async function loadCountry(code) {
  const changed = code.toLowerCase() !== currentCountry;
  currentCountry = code.toLowerCase();
  if (changed) dropLoadedItems();
  localStorage.setItem("osm_wd_country", currentCountry);
  updateUrlHash();

  if (currentMode === "reverse") {
    await loadReverseData(currentCountry);
    return;
  }

  const signal = startLoad();
  const loadingEl = showLoading(currentCountry);

  try {
    const vParam = summaryData?.updated_at ? `?v=${encodeURIComponent(summaryData.updated_at)}` : "";
    const res = await fetch(`${ImportAccess.datasetUrl(currentCountry)}${vParam}`, { signal });
    if (!res.ok) throw new Error(`Could not load ${ImportAccess.datasetUrl(currentCountry)}`);
    const dataset = await res.json();
    if (signal.aborted) return;
    // English article titles ship beside the fixed 15-slot rows; put them in slot 15 in memory.
    const enTitles = dataset.wikipedia_en;
    if (enTitles) {
      for (const it of dataset.items) {
        const title = enTitles[`Q${it[0]}`];
        if (title) it[15] = title;
      }
    }
    loadedDataset = dataset;
    window.loadedDataset = loadedDataset;

    // Set map center and zoom
    if (loadedDataset.center && loadedDataset.zoom) {
      MapController.setView(loadedDataset.center, loadedDataset.zoom);
    }

    // Update country selector
    const countrySelect = document.getElementById("country-select");
    if (countrySelect) countrySelect.value = currentCountry;

    // Apply filters and render
    applyFilters();
    renderSummaryStats();
  } catch (e) {
    if (signal.aborted) return;
    loadedDataset = window.loadedDataset = { items: [] };
    applyFilters();
    renderSummaryStats();
    console.error("Failed to load country data:", e);
    Notify.error(i18n("loadFailed", { country: countryName(currentCountry) }), {
      action: { label: i18n("btnRetry"), onClick: () => loadCountry(currentCountry) },
    });
  } finally {
    if (!signal.aborted && loadingEl) loadingEl.style.display = "none";
  }
}

async function loadReverseData(country) {
  currentCountry = country.toLowerCase();
  const signal = startLoad();
  const loadingEl = showLoading(currentCountry);

  try {
    const vParam = summaryData?.updated_at ? `?v=${encodeURIComponent(summaryData.updated_at)}` : "";
    let data = null;

    // 1. Try static JSON first
    try {
      const res = await fetch(`data/reverse_${currentCountry}.json${vParam}`, { signal });
      if (res.ok) {
        data = await res.json();
      }
    } catch (e) {
      if (signal.aborted) return;
      console.warn("Could not load static reverse json, falling back to API:", e);
    }

    // 2. Fallback to API if static JSON not present
    if (!data) data = await fetchReversePages(country, signal);
    if (signal.aborted) return;

    loadedReverseDataset = data;
    window.loadedReverseDataset = loadedReverseDataset;

    // Update country selector
    const countrySelect = document.getElementById("country-select");
    if (countrySelect) countrySelect.value = currentCountry;

    renderReverseSummaryStats();
    applyReverseFilters();
  } catch (err) {
    if (signal.aborted) return;
    console.error("Failed to load reverse data:", err);
    loadedReverseDataset = window.loadedReverseDataset = { country: currentCountry.toUpperCase(), counts: {}, items: [] };
    renderReverseSummaryStats();
    applyReverseFilters();
    // An empty map would otherwise read as "nothing to fix"; say that loading failed.
    Notify.error(i18n("loadReverseFailed", { country: countryName(currentCountry) }), {
      action: { label: i18n("btnRetry"), onClick: () => loadCountry(currentCountry) },
    });
  } finally {
    if (!signal.aborted && loadingEl) loadingEl.style.display = "none";
  }
}

function renderReverseSummaryStats() {
  const counts = loadedReverseDataset?.counts || {};
  const total = counts.total_tagged ?? "—";
  const backlinks = counts.missing_backlink || 0;
  const broken = counts.broken_osm_tag || 0;
  const conflicts = counts.conflict || 0;

  const totalEl = document.getElementById("stat-total-val");
  const missingEl = document.getElementById("stat-missing-val");
  const candEl = document.getElementById("stat-candidates-val");
  const linkedEl = document.getElementById("stat-linked-val");

  if (totalEl) totalEl.innerText = total.toLocaleString("en-US");
  if (missingEl) {
    missingEl.innerText = backlinks.toLocaleString("en-US");
    const inViewEl = document.getElementById("stat-missing-inview");
    if (inViewEl) {
      if (counts.missing_backlink_high) {
        inViewEl.style.display = "inline-block";
        inViewEl.innerText = `(${i18n("backlinksHigh", { n: counts.missing_backlink_high.toLocaleString("en-US") })})`;
      } else {
        inViewEl.style.display = "none";
      }
    }
  }
  if (candEl) candEl.innerText = broken.toLocaleString("en-US");
  if (linkedEl) linkedEl.innerText = conflicts.toLocaleString("en-US");
  document.querySelectorAll("[data-kind-count]").forEach((el) => {
    el.textContent = counts[el.dataset.kindCount]?.toLocaleString("en-US") ?? "";
  });
}

const OPTIONAL_KINDS = new Set(["review_gap", "missing_tags", "no_item", "brand_tags", "place_issue"]);

function applyReverseFilters() {
  // A shared link can set the kind too, so the key follows the filter, not the click.
  document.querySelectorAll(".reverse-filter-btn").forEach(b => {
    setPressed(b, b.dataset.kind === activeReverseKind);
  });
  if (!loadedReverseDataset || !loadedReverseDataset.items) {
    filteredReverseItems = [];
    return;
  }

  const query = searchQuery.trim().toLowerCase();
  const normQuery = ArabicUtils.normalize(query, true);
  filteredReverseItems = [];
  selectedItemIndex = -1;

  const rejected = SuggestionFeedback.rejected();
  for (const it of loadedReverseDataset.items) {
    // Between two rows unless the item itself is kept (see stepItem).
    if (it === lastVisitedItem) selectedItemIndex = filteredReverseItems.length - 0.5;

    // 0. Exclude already resolved items
    const fullOsmType = { n: "node", w: "way", r: "relation" }[it.osm_type] || it.osm_type;
    const itemKey1 = `${fullOsmType}${it.osm_id}:${it.qid}:${it.kind}`;
    const itemKey2 = `${fullOsmType}${it.osm_id}:${it.qid}:repair`;
    if (typeof WikidataEdit !== "undefined" && (WikidataEdit.isReverseResolved(itemKey1) || WikidataEdit.isReverseResolved(itemKey2))) {
      continue;
    }

    if (rejected.size && rejected.has(SuggestionFeedback.keyOf(it))) continue;

    // 1. Kind filter
    if (activeReverseKind !== "all") {
      if (it.kind !== activeReverseKind) continue;
    } else {
      // "All" means all problems; the optional queues show only when chosen
      if (OPTIONAL_KINDS.has(it.kind)) continue;
    }

    // 2. Confidence filter for missing_backlink
    if (it.kind === "missing_backlink") {
      let tier = "low";
      if (it.confidence >= 0.85) tier = "high";
      else if (it.confidence >= 0.60) tier = "medium";
      if (!activeReverseConfidence.has(tier)) continue;
    }

    // 3. Search query
    if (query) {
      const qid = (it.qid || "").toLowerCase();
      const osmId = String(it.osm_id || "");
      const names = [it.osm?.name, it.osm?.name_ar, it.osm?.name_en, it.wikidata?.name_ar, it.wikidata?.name_en]
        .filter(Boolean).join(" ").toLowerCase();
      const corpus = `${qid} ${osmId} ${names}`;
      if (!corpus.includes(query) && !(normQuery && ArabicUtils.normalize(names, true).includes(normQuery))) continue;
    }

    if (it === lastVisitedItem) selectedItemIndex = filteredReverseItems.length;
    filteredReverseItems.push(it);
  }

  // Update visible count badge
  const visibleBadge = document.getElementById("visible-count");
  if (visibleBadge) {
    visibleBadge.innerText = filteredReverseItems.length.toLocaleString("en-US");
  }
  updateWorkspaceChrome();

  // Render on map
  MapController.renderReverseItems(filteredReverseItems, (item, marker) => {
    selectReverseItem(item, marker);
  });
}

/** A re-render of an item that just left the list keeps the place it had there. */
function rememberPosition(item, list) {
  const index = list.indexOf(item);
  if (index >= 0 || item !== lastVisitedItem) selectedItemIndex = index;
  lastVisitedItem = item;
}

/** The OSM repairs this app can publish. Anything else needs a person to decide. */
function isRepairableFix(fix) {
  if (fix.target !== "osm") return false;
  if (fix.action === "remove_tag") return true;
  if (fix.action === "add_tags") return !!fix.tags?.[fix.tag];
  if (fix.action === "migrate_tag") return !!(fix.to_tag && fix.value);
  return ["replace_tag", "normalize_qid"].includes(fix.action) && !!(fix.to_qid || fix.value);
}

function selectReverseItem(item, marker = null, skipFly = false) {
  selectedItem = item;
  window.selectedItem = selectedItem;
  rememberPosition(item, filteredReverseItems);

  const osm = item.osm || {};
  const wd = item.wikidata || {};
  const lat = osm.lat || wd.lat;
  const lon = osm.lon || wd.lon;
  const qid = item.qid;
  const osmType = item.osm_type;
  const osmId = item.osm_id;
  const osmRef = `${osmType}${osmId}`;

  if (!skipFly && lat && lon && (lat !== 0 || lon !== 0)) {
    MapController.flyTo(lat, lon, 17);
  }

  const panel = document.getElementById("inspector-content");
  if (!panel) return;

  const t = TRANSLATIONS[currentLang];

  // Kind badge
  let kindLabel = t.kindMissingBacklink;
  if (item.kind === "broken_osm_tag") {
    kindLabel = t.kindBrokenTag;
  } else if (item.kind === "conflict") {
    kindLabel = t.kindConflict;
  } else if (item.kind === "review_gap") {
    kindLabel = t.kindReviewGap;
  } else if (item.kind === "missing_tags") {
    kindLabel = t.kindMissingTags;
  } else if (item.kind === "no_item") {
    kindLabel = t.kindNoItem;
  } else if (item.kind === "brand_tags") {
    kindLabel = t.kindBrandTags;
  } else if (item.kind === "place_issue") {
    kindLabel = t.kindPlaceIssue;
  }

  // Reasons HTML list
  const reasonText = (r) => window.ReverseReasons?.localize(r, currentLang) ?? r;
  const reasonsListHtml = (item.reasons || []).map(r => `<li>✓ <bdi>${escapeHtml(reasonText(r))}</bdi></li>`).join("");

  // Suggested Action Box
  let actionHtml = "";
  if (item.suggested_fix) {
    const fix = item.suggested_fix;
    if (fix.target === "wikidata" && fix.action === "add_claim") {
      const qsUrl = MappingTools.getQuickStatementsUrl(qid, fix.property, fix.value);
      actionHtml = `
        <div class="reverse-action-card">
          <div class="reverse-action-header">${icon("bolt")} ${t.labelSuggestedFix} ${t.actionAddClaim}</div>
          <div class="rv-desc">
            <code>${escapeHtml(qid)} ➔ ${escapeHtml(fix.property)} = "${escapeHtml(fix.value)}"</code>
          </div>
          <div class="rv-btn-row rv-btn-row--spaced">
            <button id="btn-wd-add-claim" class="btn btn-wd-claim rv-btn">
              ${icon("bolt")} ${t.btnAddToWikidata}
            </button>
            <a href="${qsUrl}" target="_blank" rel="noopener" class="btn btn-qs-action rv-btn">
              ${t.btnOpenQsDirect}
            </a>
          </div>
          <div class="rv-btn-row">
            <button id="btn-copy-qs-line" class="btn rv-btn rv-btn-ghost">
              ${icon("copy")} ${t.btnQuickStatements}
            </button>
            <button id="btn-live-verify" class="btn rv-btn rv-btn-ghost">
              ${icon("search")} ${t.btnLiveVerify} (V)
            </button>
          </div>
        </div>
      `;
    } else if (fix.action === "create_item") {
      actionHtml = `
        <div class="reverse-action-card">
          <div class="reverse-action-header">${t.labelSuggestedFix} ${t.actionCreateItem}</div>
          <div class="rv-desc">${t.createItemDesc}</div>
          <div class="rv-desc" id="existing-items" aria-live="polite">${t.searchingWikidata}</div>
          <div class="rv-btn-row">
            <a href="${escapeHtml(MappingTools.getWikidataSearchUrl(osm.name_ar))}" target="_blank" rel="noopener" class="btn rv-btn">
              ${icon("search")} ${t.btnSearchWikidata} ↗
            </a>
            <a href="https://www.wikidata.org/wiki/Special:NewItem" target="_blank" rel="noopener" class="btn rv-btn">
              ${t.btnCreateItem} ↗
            </a>
          </div>
        </div>
      `;
    } else {
      const repairable = isRepairableFix(fix);
      let desc = repairable ? t.actionReplaceTag : t.actionManualReview;
      if (repairable && fix.action === "migrate_tag") {
        desc = `${t.actionMigrateTag}: <code>${escapeHtml(fix.from_tag)}</code> ➔ <code>${escapeHtml(fix.to_tag)}=${escapeHtml(fix.value)}</code>`;
      } else if (fix.action === "remove_tag") {
        desc = `${t.actionRemoveTag}: <code>${escapeHtml(fix.tag)}</code>`;
      } else if (fix.action === "check_names") {
        desc = `${t.actionCheckNames} ${Object.entries(fix.tags)
          .map(([k, v]) => `<br><code dir="ltr">${escapeHtml(k)}=<bdi>${escapeHtml(v)}</bdi></code>`).join("")}`;
      } else if (repairable && fix.action === "add_tags") {
        desc = `${t.actionAddTags} ${Object.entries(fix.tags)
          .map(([k, v]) => `<br><code dir="ltr">${escapeHtml(k)}=<bdi>${escapeHtml(v)}</bdi></code>`).join("")}`;
      } else if (fix.action === "merge_places") {
        const other = OsmAuth.parseOsmRef(fix.value);
        desc = `${t.actionMergePlaces} <a class="qid-link" href="https://www.openstreetmap.org/${other.type}/${other.id}" target="_blank" rel="noopener" dir="ltr">${other.type}/${other.id} ↗</a>`;
      } else if (item.kind === "brand_tags") {
        desc = `${repairable ? t.actionReplaceBrand : t.actionCheckBrand} <code dir="ltr">${escapeHtml(fix.tag)}=${escapeHtml(fix.value)}</code>`;
      }
      actionHtml = `
        <div class="reverse-action-card reverse-action-card--osm">
          <div class="reverse-action-header">${icon("wrench")} ${t.labelSuggestedFix}</div>
          <div class="rv-desc">${desc}</div>
          ${repairable ? `<div class="rv-btn-row rv-btn-row--spaced">
            <button id="btn-osm-repair-tag" class="btn btn-osm-repair rv-btn">
              ${icon("wrench")} ${t.btnOsmRepairTag}
            </button>
          </div>` : ""}
          <div class="rv-btn-row">
            <button id="btn-reverse-josm" class="btn rv-btn rv-btn-ghost">
              ${icon("map")} ${t.btnJosmZoom} <kbd class="kbd-inline">J</kbd>
            </button>
            <button id="btn-reverse-id" class="btn rv-btn rv-btn-ghost">
              ${icon("edit")} ${t.btnEditId} <kbd class="kbd-inline">I</kbd>
            </button>
          </div>
        </div>
      `;
    }
  }

  const fullOsmType = { n: "node", w: "way", r: "relation" }[osmType] || osmType;
  const osmUrl = `https://www.openstreetmap.org/${fullOsmType}/${osmId}`;
  // A broken tag's value is free text from OSM.
  const wdUrl = `https://www.wikidata.org/wiki/${encodeURIComponent(qid)}`;

  panel.innerHTML = `
    <div class="inspector-header">
      <div class="inspector-title-group">
        <h2>${escapeHtml(osm.name || osm.name_ar || wd.name_ar || wd.name_en || qid)}</h2>
      </div>
      <div class="status-badge-container">
        <span class="badge"><i class="dot dot--${escapeHtml(item.kind)}" aria-hidden="true"></i>${escapeHtml(kindLabel)}</span>
        ${qid ? copyLinkButtonHtml(t) : ""}
      </div>
    </div>
    ${linkPairHtml(qid, osmRef, { missing_backlink: "backlink", missing_tags: "linked", no_item: "missing", brand_tags: "missing", place_issue: "missing" }[item.kind] || "broken")}

    <!-- Side by Side Details -->
    <div class="reverse-card-grid">
      <div class="reverse-elem-box">
        <h3>${t.labelOsmElement}</h3>
        <table class="meta-table">
          ${osm.name ? `<tr><td>${t.lblName}</td><td><strong>${escapeHtml(osm.name)}</strong></td></tr>` : ""}
          ${osm.name_ar && osm.name_ar !== osm.name ? `<tr><td>${t.lblArabic}</td><td>${escapeHtml(osm.name_ar)}</td></tr>` : ""}
          ${osm.main_key ? `<tr><td>${t.lblTag}</td><td><code>${escapeHtml(osm.main_key)}=${escapeHtml(osm.main_val)}</code></td></tr>` : ""}
        </table>
      </div>

      <div class="reverse-elem-box">
        <h3>${t.labelWdEntity}</h3>
        <table class="meta-table">
          ${qid ? "" : `<tr><td>${t.noWikidataItem}</td></tr>`}
          ${wd.name_ar ? `<tr><td>${t.lblArabic}</td><td><strong>${escapeHtml(wd.name_ar)}</strong></td></tr>` : ""}
          ${wd.name_en ? `<tr><td>${t.lblEnglish}</td><td>${escapeHtml(wd.name_en)}</td></tr>` : ""}
          ${wd.dist_m !== undefined && wd.dist_m !== null ? `<tr><td>${t.lblDistance}</td><td><code>${wd.dist_m}m</code></td></tr>` : ""}
        </table>
      </div>
    </div>

    <!-- Reasons & Matching -->
    <div class="reverse-reasons-wrap">
      <h3>${t.labelReasons}${["missing_tags", "no_item"].includes(item.kind) ? "" : ` (${escapeHtml(i18n("confidencePct", { n: Math.round((item.confidence || 0) * 100) }))})`}</h3>
      <ul class="reverse-reasons-list">
        ${reasonsListHtml || `<li>${t.noExtraNotes}</li>`}
      </ul>
    </div>

    ${actionHtml}
    ${SuggestionFeedback.html(item)}
    <div id="wd-enrich-slot"></div>

    <!-- External Navigation Links -->
    <div class="inspector-section rv-external-links">
      <div class="rv-btn-row rv-btn-row--nowrap">
        <a href="${osmUrl}" target="_blank" rel="noopener" class="btn rv-btn rv-btn-ghost rv-link-btn">
          ${t.viewInOsm} ↗
        </a>
        ${qid ? `<a href="${wdUrl}" target="_blank" rel="noopener" class="btn rv-btn rv-btn-ghost rv-link-btn">
          ${t.viewInWikidata} ↗
        </a>` : ""}
      </div>
    </div>
  `;

  // Attach button events in drawer
  wireCopyLinkButton(t);
  SuggestionFeedback.wire(panel, item, refreshViewAfterFeedback);
  updateUrlHash();

  if (item.suggested_fix?.action === "create_item") showItemsOfSameName(item);

  const copyQsBtn = document.getElementById("btn-copy-qs-line");
  if (copyQsBtn && item.suggested_fix) {
    copyQsBtn.addEventListener("click", () => {
      const line = MappingTools.getQuickStatements(item.qid, `${fullOsmType}/${osmId}`);
      navigator.clipboard.writeText(line).then(() => {
        copyQsBtn.textContent = `✓ ${i18n("copiedToClipboard")}`;
        setTimeout(() => { copyQsBtn.innerHTML = `${icon("copy")} ${t.btnQuickStatements}`; }, 2000);
      });
    });
  }

  const verifyBtn = document.getElementById("btn-live-verify");
  if (verifyBtn) {
    const idleVerifyHtml = verifyBtn.innerHTML;
    const runVerify = async () => {
      verifyBtn.disabled = true;
      verifyBtn.textContent = i18n("verifying");
      try {
        const res = await fetch(`/api/v1/verify/${item.qid}?osm_type=${fullOsmType}&osm_id=${osmId}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const vData = await res.json();
        if (selectedItem !== item) return;
        if (notifyUnusableEntity(vData, item.qid)) {
          verifyBtn.disabled = false;
          verifyBtn.innerHTML = idleVerifyHtml;
          return;
        }
        verifyBtn.innerHTML = `${icon("check")} ${escapeHtml(i18n("verifyOk"))}`;
        const missing = vData.wikidata?.missing_constraints || [];
        const unref = vData.wikidata?.unreferenced_osm_claims || [];
        const enrichSlot = document.getElementById("wd-enrich-slot");
        if (enrichSlot) {
          renderWikidataEnrichCard(enrichSlot, {
            qid: item.qid,
            osmType: fullOsmType,
            osmId,
            missingConstraints: missing,
            unreferencedClaims: unref
          });
        }
        if (missing.length > 0) {
          Notify.info(i18n("verifyOkMissingConstraints", { rev: vData.wikidata?.lastrevid ?? "–", props: missing.join(", ") }), {
            link: { href: wdUrl, label: t.viewInWikidata },
          });
        } else {
          Notify.success(i18n("verifyOkDetail", { rev: vData.wikidata?.lastrevid ?? "–" }));
        }
      } catch (err) {
        if (selectedItem !== item) return;
        // Give the button back so the editor can retry instead of a dead "error" label.
        verifyBtn.disabled = false;
        verifyBtn.innerHTML = idleVerifyHtml;
        Notify.error(i18n("verifyFailed", { error: err.message }), {
          action: { label: i18n("btnRetry"), onClick: runVerify },
        });
      }
    };
    verifyBtn.addEventListener("click", runVerify);
  }

  const josmBtn = document.getElementById("btn-reverse-josm");
  if (josmBtn) {
    josmBtn.addEventListener("click", () => {
      MappingTools.josmLoadAndZoom(lat, lon, osmRef);
    });
  }

  const idBtn = document.getElementById("btn-reverse-id");
  if (idBtn) {
    idBtn.addEventListener("click", () => {
      window.open(MappingTools.getIdEditorUrl(lat, lon, osmRef), "_blank");
    });
  }

  const wdClaimBtn = document.getElementById("btn-wd-add-claim");
  if (wdClaimBtn && item.suggested_fix) {
    wdClaimBtn.addEventListener("click", async () => {
      if (typeof WikidataAuth === "undefined" || !WikidataAuth.isAuthenticated()) {
        const wantLogin = await ConfirmDialog.ask({
          title: i18n("loginWd"),
          message: i18n("wdLoginPrompt"),
          confirmLabel: i18n("confirmLogin"),
        });
        if (wantLogin && typeof WikidataAuth !== "undefined") {
          WikidataAuth.startLogin();
        }
        return;
      }

      wdClaimBtn.disabled = true;
      wdClaimBtn.textContent = i18n("wdAdding");

      try {
        // One edit the user just clicked: tolerate the WDQS lag that blocks the strict default.
        const result = await WikidataEdit.addOsmBacklink(qid, fullOsmType, osmId, null, {
          maxlag: WikidataEdit.MAXLAG_INTERACTIVE_SECONDS
        });
        window.dispatchEvent(new CustomEvent("osm-history-updated"));
        const ref = `${fullOsmType}/${osmId}`;
        if (result.skipped) {
          Notify.info(i18n("wdClaimExists", { ref, qid }));
          refreshReverseViewAfterPush(item);
          return;
        }
        Notify.success(i18n("wdClaimAdded", { ref, qid }), {
          link: { href: `https://editgroups.toolforge.org/b/CB/${WikidataEdit.getBatchId()}/`, label: i18n("viewEditGroups") },
        });
        const missing = result.missingConstraints || [];
        if (missing.length > 0) {
          Notify.info(i18n("wdMissingConstraints", { qid, props: missing.join(", ") }), {
            link: { href: wdUrl, label: t.viewInWikidata },
          });
        }
        refreshReverseViewAfterPush(item);
      } catch (err) {
        console.error("Wikidata claim error:", err);
        wdClaimBtn.disabled = false;
        wdClaimBtn.innerHTML = `${icon("bolt")} ${t.btnAddToWikidata}`;
        Notify.error(i18n("wdClaimFailed", { error: err.message }), {
          action: { label: i18n("btnRetry"), onClick: () => wdClaimBtn.click() },
        });
      }
    });
  }

  const osmRepairBtn = document.getElementById("btn-osm-repair-tag");
  if (osmRepairBtn && item.suggested_fix) {
    osmRepairBtn.addEventListener("click", async () => {
      if (!isRepairableFix(item.suggested_fix)) return;
      if (typeof OsmAuth === "undefined" || !OsmAuth.isLoggedIn()) {
        Notify.info(i18n("loginOsmFirst"));
        if (typeof OsmAuth !== "undefined") {
          OsmAuth.startLogin();
        }
        return;
      }

      const fix = item.suggested_fix;
      let repairType;
      let opts = {
        countryCode: currentCountry,
        qid: item.qid,
        featureName: osm.name || osm.name_ar || wd.name_ar || wd.name_en || `${fullOsmType}/${osmId}`
      };

      if (fix.action === "replace_tag" || fix.action === "normalize_qid") {
        repairType = "replace";
        opts.newQid = fix.to_qid || fix.value;
        opts.fromTag = fix.tag || "wikidata";
      } else if (fix.action === "migrate_tag") {
        repairType = "migrate";
        opts.fromTag = fix.from_tag || "wikidata";
        opts.targetKey = fix.to_tag;
        opts.newQid = fix.value;
      } else if (fix.action === "remove_tag") {
        repairType = "remove";
        opts.fromTag = fix.tag || "wikidata";
      } else if (fix.action === "add_tags") {
        repairType = "add";
        opts.fromTag = fix.tag;
        opts.tags = fix.tags;
      }
      if (item.kind === "brand_tags") opts.source = "name-suggestion-index";

      // The dataset scan saw this value in `fromTag`; if the live element differs,
      // someone edited it since and the dialog blocks the repair.
      opts.expectedValue = fix.action === "add_tags" ? "" : item.qid;

      const idleHtml = osmRepairBtn.innerHTML;
      osmRepairBtn.disabled = true;
      osmRepairBtn.textContent = t.tagRepairLoading;

      let preview;
      try {
        preview = await OsmAuth.previewOsmTagRepair(`${fullOsmType}/${osmId}`, repairType, opts);
      } catch (err) {
        console.error("OSM repair preview error:", err);
        Notify.error(`${t.tagRepairFetchFailed} ${osmErrorText(err)}`, {
          action: { label: i18n("btnRetry"), onClick: () => osmRepairBtn.click() },
        });
        return;
      } finally {
        osmRepairBtn.disabled = false;
        osmRepairBtn.innerHTML = idleHtml;
      }

      const res = await TagRepairDialog.open(preview, {
        t,
        onConfirm: (comment) => OsmAuth.applyOsmTagRepair(preview, { comment }),
      });
      if (!res) return;

      window.dispatchEvent(new CustomEvent("osm-history-updated"));
      const done = refreshReverseViewAfterPush(item);
      if (!done) {
        Notify.success(t.tagRepairSuccess.replace("{id}", res.changesetId), {
          link: { href: res.changesetUrl, label: t.viewInOsm },
        });
      } else {
        const link = document.createElement("a");
        link.href = res.changesetUrl;
        link.target = "_blank";
        link.rel = "noopener";
        link.className = "qid-link";
        link.textContent = `${t.tagRepairSuccess.replace("{id}", res.changesetId)} ↗`;
        done.appendChild(link);
      }
    });
  }
}

/** Lists the Wikidata items a live search finds for a place without one, so nobody creates a second item. */
async function showItemsOfSameName(item) {
  const { name_ar, name_en } = item.osm;
  const t = TRANSLATIONS[currentLang];
  let html;
  try {
    const found = (await Promise.all([
      WikidataEdit.searchAdminEntities(name_ar, "ar"), WikidataEdit.searchAdminEntities(name_en, "en"),
    ])).flat();
    const unique = [...new Map(found.map((it) => [it.id, it])).values()];
    html = unique.length ? `${t.itemsOfSameName}<ul class="reverse-reasons-list">${unique.map((it) =>
      `<li><a href="https://www.wikidata.org/wiki/${escapeHtml(it.id)}" target="_blank" rel="noopener" class="qid-link"><bdi>${escapeHtml(it.label)}</bdi> ↗</a> <bdi>${escapeHtml(it.description)}</bdi></li>`).join("")}</ul>`
      : t.noItemOfSameName;
  } catch (err) {
    console.warn("Wikidata search failed:", err);
    html = t.searchWikidataFailed;
  }
  const slot = document.getElementById("existing-items");
  if (slot && selectedItem === item) slot.innerHTML = html;
}

/**
 * After an item was pushed: refreshes the list, and shows "done" only if that item is still
 * the open one. Returns the "done" element, or null when the editor has moved on.
 */
function refreshReverseViewAfterPush(item) {
  if (currentMode !== "reverse") return null;
  applyReverseFilters();
  renderReverseSummaryStats();
  if (selectedItem !== item) return null;
  closeInspector();
  const panel = document.getElementById("inspector-content");
  if (panel) {
    panel.innerHTML = `
      <div class="empty-state done-state">
        <div class="empty-icon">${icon("check")}</div>
        <h2>${escapeHtml(i18n("doneTitle"))}</h2>
        <p>${escapeHtml(i18n("doneDesc"))}</p>
      </div>
    `;
  }
  return panel?.querySelector(".done-state") ?? null;
}

/** After a suggestion was marked as wrong, or the mark was undone: updates the list and the open item. */
function refreshViewAfterFeedback(item, rejected) {
  const forward = Array.isArray(item);
  const staged = forward && BatchManager.getStagedItems().find((s) => s.qid === `Q${item[0]}`);
  // A rejected link must not go out with the next batch.
  if (rejected && staged && staged.osmRef === item[8]) BatchManager.remove(staged.qid);

  // The editor may have switched mode or country while the report was sent.
  const items = (currentMode === "reverse" ? loadedReverseDataset : loadedDataset)?.items;
  if (!items?.includes(item)) return;
  if (forward) applyFilters();
  else applyReverseFilters();
  if (rejected && selectedItem === item) closeInspector();
  else if (!rejected && (!selectedItem || selectedItem === item)) selectItem(item);
}

/** Says so when Wikidata deleted or redirected the item; returns whether it did. */
function notifyUnusableEntity(vData, qid) {
  if (vData.status === "redirected") {
    Notify.info(i18n("verifyRedirected", { qid, target: vData.redirect_to || "–" }));
    return true;
  }
  if (vData.status === "missing" || vData.exists === false) {
    Notify.error(i18n("verifyMissing", { qid }));
    return true;
  }
  return false;
}

// ---- Workspace chrome: primary "next" action, refine counts, login hint ----

/** Forward items still need a human (not linked); every reverse item is an open issue. */
function makeActionableTest() {
  if (currentMode === "reverse") return () => true;
  const verified = LiveVerifier.getVerifiedCache();
  return (item) => (verified[`Q${item[0]}`] ? 2 : item[4]) !== 2;
}

/**
 * Selects the next (dir=1) or previous (dir=-1) item, wrapping around. Prefers items that
 * still need work, so "next" never lands on something already linked; if the current
 * filter holds nothing actionable it walks every item instead.
 */
function stepItem(dir) {
  const list = currentMode === "reverse" ? filteredReverseItems : filteredItems;
  const n = list.length;
  if (!n) return;
  const isActionable = makeActionableTest();
  const pool = list.some(isActionable) ? isActionable : () => true;
  // A half index means the last visited item left the list from between two rows.
  const from = dir > 0 ? Math.floor(selectedItemIndex) : Math.ceil(selectedItemIndex);
  const start = selectedItemIndex >= 0 && from <= n ? from : (dir > 0 ? -1 : 0);
  for (let k = 1; k <= n; k++) {
    const item = list[(((start + dir * k) % n) + n) % n];
    if (pool(item)) {
      if (currentMode === "reverse") selectReverseItem(item);
      else selectItem(item);
      return;
    }
  }
}

/** Number of filters that differ from the workspace defaults. */
function activeRefineCount() {
  if (currentMode === "reverse") {
    const defaults = ["high", "medium"];
    const extra = [...activeReverseConfidence].filter((c) => !defaults.includes(c)).length;
    const missing = defaults.filter((c) => !activeReverseConfidence.has(c)).length;
    return extra + missing;
  }
  return (filterHasWiki ? 1 : 0) + (filterMissingAr ? 1 : 0) + (filterHasPhoto ? 1 : 0) + (filterHideDemolished ? 0 : 1)
    + (6 - activeCategoryFilters.size);
}

/** Has an English Wikipedia article but no Arabic one. */
const needsArabicArticle = (item) => !item[11] && !!item[15];

const AR_WORKLIST_LIMIT = 200;

/** The "Arabic articles needed" list: the filtered places that only have an English article. */
function renderArabicWorklist() {
  const list = document.getElementById("ar-worklist-items");
  if (!list || currentMode === "reverse") return;
  const items = filteredItems.filter(needsArabicArticle);
  const count = items.length.toLocaleString("en-US");
  document.getElementById("ar-worklist-count").textContent = count;

  const more = document.getElementById("ar-worklist-more");
  more.hidden = items.length > 0 && items.length <= AR_WORKLIST_LIMIT;
  more.textContent = items.length ? i18n("arWorklistMore", { shown: AR_WORKLIST_LIMIT, n: count }) : i18n("arWorklistEmpty");

  // Filtering runs on every keystroke, so build the rows only while the list is open.
  if (!document.getElementById("ar-worklist").open) return list.replaceChildren();
  items.sort((a, b) => a[15].localeCompare(b[15], "en"));
  list.replaceChildren(...items.slice(0, AR_WORKLIST_LIMIT).map((item) => {
    const row = document.createElement("li");
    const btn = document.createElement("button");
    btn.type = "button";
    const title = document.createElement("bdi");
    title.lang = "en";
    title.textContent = item[15];
    btn.append(title);
    if (item[5]) {
      const arabic = document.createElement("small");
      arabic.lang = "ar";
      arabic.textContent = item[5];
      btn.append(arabic);
    }
    btn.addEventListener("click", () => selectItem(item));
    row.append(btn);
    return row;
  }));
}

function updateWorkspaceChrome() {
  const reverse = currentMode === "reverse";
  const list = reverse ? filteredReverseItems : filteredItems;
  const remaining = list.filter(makeActionableTest()).length;

  const label = document.getElementById("review-next-label");
  if (label) {
    const key = reverse ? "reviewNextReverse" : "reviewNextForward";
    label.setAttribute("data-i18n", key);
    label.textContent = i18n(key);
  }
  const nextBtn = document.getElementById("btn-review-next");
  if (nextBtn) nextBtn.disabled = list.length === 0;
  const remainingEl = document.getElementById("review-remaining");
  if (remainingEl) {
    remainingEl.textContent = i18n("reviewRemaining", {
      n: remaining.toLocaleString("en-US"),
      shown: list.length.toLocaleString("en-US"),
    });
  }

  const count = activeRefineCount();
  const countEl = document.getElementById(reverse ? "refine-count-reverse" : "refine-count-forward");
  if (countEl) {
    countEl.textContent = count ? i18n("refineActive", { n: count }) : "";
    countEl.hidden = !count;
  }
  updateAuthHint();
}

/** Says which account the current workspace needs, only while that account is missing. */
function updateAuthHint() {
  const reverse = currentMode === "reverse";
  const osmIn = typeof OsmAuth !== "undefined" && !!OsmAuth.getUserName();
  const wdIn = typeof WikidataAuth !== "undefined" && WikidataAuth.isAuthenticated();
  // Wikidata login only matters for Reverse QA (adding back-links); keep it out of the
  // forward workspace unless the editor is already signed in.
  const wdCard = document.getElementById("wd-auth-card");
  if (wdCard) wdCard.hidden = !reverse && !wdIn;

  const hint = document.getElementById("auth-hint");
  if (!hint) return;
  let key = null;
  if (reverse && (!osmIn || !wdIn)) key = "authHintReverse";
  else if (!reverse && !osmIn) key = "authHintForward";
  hint.hidden = !key;
  hint.textContent = key ? i18n(key) : "";
}

/** <details data-refine> panels remember whether the editor left them open. */
function setupRefinePanels() {
  document.querySelectorAll("details[data-refine]").forEach((el) => {
    const storageKey = `osm_wd_refine_${el.dataset.refine}`;
    if (localStorage.getItem(storageKey) === "open") el.open = true;
    el.addEventListener("toggle", () => {
      localStorage.setItem(storageKey, el.open ? "open" : "closed");
    });
  });
  const nextBtn = document.getElementById("btn-review-next");
  if (nextBtn) nextBtn.addEventListener("click", () => stepItem(1));
}

/** Empties the place panel; CSS hides it while it is empty. "Next" continues from the same place. */
function closeInspector() {
  selectedItem = null;
  window.selectedItem = null;
  MapController.clearCandidatesFromMap();
  document.getElementById("inspector-content")?.replaceChildren();
  updateUrlHash();
}

/** Sets data-i18n too, so a language change keeps the labels of the current mode. */
function setStatLabels(keys) {
  ["total", "missing", "candidates", "linked"].forEach((name, i) => {
    const el = document.getElementById(`stat-${name}-lbl`);
    if (!el) return;
    el.setAttribute("data-i18n", keys[i]);
    el.innerText = i18n(keys[i]);
  });
}

async function switchMode(mode) {
  if (mode === currentMode) return;
  currentMode = mode;
  clearTimeout(viewportTimer);
  document.querySelectorAll('[id^="stat-"][id$="-inview"]').forEach(el => {
    el.style.display = "none";
  });
  // Forward items are arrays and reverse items objects; a selection never carries across modes.
  dropLoadedItems();
  ImportAccess.applyUI();

  const btnFwd = document.getElementById("btn-mode-forward");
  const btnRev = document.getElementById("btn-mode-reverse");
  const panelFwd = document.getElementById("forward-controls-panel");
  const panelRev = document.getElementById("reverse-controls-panel");

  if (currentMode === "forward") {
    if (btnFwd) { btnFwd.classList.add("active"); btnFwd.setAttribute("aria-pressed", "true"); }
    if (btnRev) { btnRev.classList.remove("active"); btnRev.setAttribute("aria-pressed", "false"); }
    if (panelFwd) panelFwd.style.display = "block";
    if (panelRev) panelRev.style.display = "none";

    setStatLabels(["statTotal", "statMissing", "statCandidates", "statLinked"]);

    await loadCountry(currentCountry);
  } else {
    if (btnFwd) { btnFwd.classList.remove("active"); btnFwd.setAttribute("aria-pressed", "false"); }
    if (btnRev) { btnRev.classList.add("active"); btnRev.setAttribute("aria-pressed", "true"); }
    if (panelFwd) panelFwd.style.display = "none";
    if (panelRev) panelRev.style.display = "block";

    setStatLabels(["statReverseTotal", "statReverseBacklinks", "statReverseBroken", "statReverseConflicts"]);

    await loadReverseData(currentCountry);
  }
}

function applyFilters() {
  if (!loadedDataset || !loadedDataset.items) return;

  const items = loadedDataset.items;
  filteredItems = [];
  selectedItemIndex = -1;
  const verifiedCache = LiveVerifier.getVerifiedCache();
  const rejected = SuggestionFeedback.rejected();

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    // Between two rows unless the item itself is kept (see stepItem).
    if (item === lastVisitedItem) selectedItemIndex = filteredItems.length - 0.5;
    const cat = item[3];
    const qid = `Q${item[0]}`;
    const localVer = verifiedCache[qid];
    const status = localVer ? 2 : item[4];
    const nameAr = item[5] || "";
    const nameEn = (item[6] || "").toLowerCase();
    const p31 = item[7] || "";
    const image = item[10] || "";
    const wikiAr = item[11] || "";

    // Status filter
    if (activeStatusFilter !== "all" && status !== activeStatusFilter) {
      continue;
    }

    // Candidates this mapper marked as wrong
    if (status === 1 && rejected.size && rejected.has(SuggestionFeedback.keyOf(item))) {
      continue;
    }

    // Quality Filter: Hide Linked features
    if (filterHideLinked && status === 2) {
      continue;
    }

    // Category filter
    if (!activeCategoryFilters.has(cat)) {
      continue;
    }

    // Quality Filter: Hide Demolished / Historical Ruins
    if (filterHideDemolished) {
      if (
        p31 === "Q19860854" || // destroyed building or structure
        p31 === "Q15893266" || // former entity
        nameAr.includes("سابق") ||
        nameAr.includes("مهدم") ||
        nameAr.includes("موقع قديم") ||
        nameEn.includes("former") ||
        nameEn.includes("demolished") ||
        nameEn.includes("destroyed")
      ) {
        continue;
      }
    }

    // Quality Filter: Has Wikipedia
    if (filterHasWiki && !wikiAr && !item[15]) {
      continue;
    }

    // Quality Filter: English article only
    if (filterMissingAr && !needsArabicArticle(item)) {
      continue;
    }

    // Quality Filter: Has Photo
    if (filterHasPhoto && !image) {
      continue;
    }

    // Fast Mosques Toggle
    if (filterHideMosques && (cat === 6 || p31 === "Q32815")) {
      continue;
    }

    // Search query filter
    if (searchQuery && !ArabicUtils.matchesQuery(item, searchQuery)) {
      continue;
    }

    if (item === lastVisitedItem) selectedItemIndex = filteredItems.length;
    filteredItems.push(item);
  }

  // Update visible count badge
  const visibleBadge = document.getElementById("visible-count");
  if (visibleBadge) {
    visibleBadge.innerText = filteredItems.length.toLocaleString("en-US");
  }
  updateWorkspaceChrome();
  renderArabicWorklist();

  // Render on map
  MapController.renderItems(filteredItems, (item, marker) => {
    selectItem(item, marker);
  });

  // Update viewport statistics if enabled
  if (viewportStatsEnabled) {
    scheduleViewportStats();
  }
}

function scheduleViewportStats() {
  if (!viewportStatsEnabled || !filteredItems) return;
  clearTimeout(viewportTimer);
  viewportTimer = setTimeout(computeViewportStats, 150);
}

function computeViewportStats() {
  if (currentMode === "reverse") return;
  const bounds = MapController.getBounds();
  if (!bounds || !filteredItems) return;

  const s = bounds.getSouth(), n = bounds.getNorth();
  const w = bounds.getWest(), e = bounds.getEast();

  let vpTotal = 0, vpMissing = 0, vpCandidates = 0, vpLinked = 0;
  const verifiedCache = LiveVerifier.getVerifiedCache();

  for (let i = 0; i < filteredItems.length; i++) {
    const it = filteredItems[i];
    const lat = it[1];
    const lon = it[2];
    if (lat >= s && lat <= n && lon >= w && lon <= e) {
      vpTotal++;
      const qid = `Q${it[0]}`;
      const localVer = verifiedCache[qid];
      const st = localVer ? 2 : it[4];
      if (st === 0) vpMissing++;
      else if (st === 1) vpCandidates++;
      else if (st === 2) vpLinked++;
    }
  }

  const t = TRANSLATIONS[currentLang];
  const suffix = t.inViewSuffix || "in view";

  const setBadge = (id, count) => {
    const el = document.getElementById(id);
    if (!el) return;
    if (viewportStatsEnabled) {
      el.style.display = "inline-block";
      el.innerText = `(${count.toLocaleString("en-US")} ${suffix})`;
    } else {
      el.style.display = "none";
    }
  };

  setBadge("stat-total-inview", vpTotal);
  setBadge("stat-missing-inview", vpMissing);
  setBadge("stat-candidates-inview", vpCandidates);
  setBadge("stat-linked-inview", vpLinked);
}

function selectItem(item, marker = null, skipFly = false) {
  // The batch dialog re-renders window.selectedItem, which is a reverse item in Reverse QA.
  if (!Array.isArray(item)) return selectReverseItem(item, marker, skipFly);
  selectedItem = item;
  window.selectedItem = selectedItem;
  rememberPosition(item, filteredItems);

  const qid = `Q${item[0]}`;
  const lat = item[1];
  const lon = item[2];
  const status = item[4];
  const nameAr = item[5] || "";
  const nameEn = item[6] || "";
  const p31 = item[7] || "";
  const osmRef = item[8] || "";
  const candInfo = item[9] || "";
  const imageUrl = commonsImageUrl(item[10]);
  const wikiAr = safeUrl(item[11]);
  const website = safeUrl(item[12]);
  const dissolvedYear = item[13] || "";
  const socialPipe = item[14] || "";

  // Fly to feature if not skipped
  if (!skipFly) {
    MapController.flyTo(lat, lon, 17);
  }

  // Clear previous candidate preview connector lines from map
  MapController.clearCandidatesFromMap();

  // Check if locally verified
  const localVer = LiveVerifier.isLocallyVerified(qid);
  const effectiveStatus = localVer ? 2 : status;
  const effectiveOsmRef = localVer ? localVer.osm_ref : osmRef;

  // Human-readable label for the P31 class (fetched from Wikidata if not cached yet)
  const p31Entry = p31 ? WikidataLabels.get(p31) : null;

  // Generate suggested tags
  // A place that exists in OSM only gets the link: names and other values from Wikidata need a source check first
  const tags = effectiveStatus === 0 ? TagGenerator.generateTags(item) : { wikidata: qid };
  const tagsLines = TagGenerator.formatAsLines(tags);
  const osmXml = TagGenerator.formatAsOsmXml(item, tags);

  // Show Inspector Panel
  const panel = document.getElementById("inspector-content");
  if (!panel) return;

  const t = TRANSLATIONS[currentLang];
  const statusBadges = {
    0: `<span class="badge"><i class="dot dot--status-0" aria-hidden="true"></i>${t.statusMissing}</span>`,
    1: `<span class="badge"><i class="dot dot--status-1" aria-hidden="true"></i>${t.statusCandidates}</span>`,
    2: `<span class="badge"><i class="dot dot--status-2" aria-hidden="true"></i>${t.statusLinked}</span>`
  };

  const statusBadgeHtml = localVer 
    ? `<span class="badge"><i class="dot dot--status-2" aria-hidden="true"></i>${t.liveFound}</span>`
    : statusBadges[effectiveStatus];

  let candHtml = "";
  if (effectiveStatus === 1 && candInfo) {
    const matchMatch = candInfo.match(/^(\d+)%\s+Match\s*\|\s*(.*)$/i);
    let displayInfo = candInfo;
    let confidenceBadge = "";
    if (matchMatch) {
      const pct = parseInt(matchMatch[1], 10);
      const rest = matchMatch[2];
      const badgeClass = pct >= 90 ? "badge-ai-high" : (pct >= 75 ? "badge-ai-mid" : "badge-ai-low");
      confidenceBadge = `<span class="badge-ai-conf ${badgeClass}">${escapeHtml(i18n("matchConfidence", { n: pct }))}</span>`;
      displayInfo = rest;
    }
    const evidence = loadedDataset?.match_evidence?.[qid];
    const signals = [];
    if (evidence?.via) {
      const near = (currentLang === "ar" && evidence.near_ar) || evidence.near_en || evidence.near_ar;
      signals.push(i18n({ wikipedia: "viaWikipedia", website: "viaWebsite", osm_id: "viaOsmId", region: "viaRegion" }[evidence.via], { near }));
      if (evidence.no_coords) signals.push(i18n("noCoordsNote"));
    } else if (evidence) {
      if (evidence.ar) signals.push(i18n("simAr", { n: evidence.ar }));
      if (evidence.en) signals.push(i18n("simEn", { n: evidence.en }));
      if (evidence.clean > evidence.ar) signals.push(i18n("simClean", { n: evidence.clean }));
      signals.push(i18n(evidence.type > 0 ? "typeAgrees" : evidence.type < 0 ? "typeConflict" : "typeUnknown"));
    }
    candHtml = `
      <div class="candidate-box">
        <div class="candidate-box-head">
          <h3>${escapeHtml(i18n("suggestedCandidate"))}</h3>
          ${confidenceBadge}
        </div>
        <div class="cand-details">${escapeHtml(displayInfo)}</div>
        ${signals.length ? `<div class="cand-details">${escapeHtml(signals.join(" · "))}</div>` : ""}
      </div>
    `;
  }

  let mediaHtml = "";
  if (imageUrl) {
    mediaHtml += `
      <button type="button" class="photo-zoom-btn" aria-label="${escapeHtml(`${i18n("clickToEnlarge")}: ${nameAr || nameEn || qid}`)}">
        <img src="${escapeHtml(imageUrl)}?width=400" alt="${escapeHtml(nameAr || nameEn)}" class="inspector-thumb clickable" loading="lazy" title="${escapeHtml(i18n("clickToEnlarge"))}" />
        <span class="image-zoom-hint">${icon("search")} ${escapeHtml(i18n("zoomImage"))}</span>
      </button>
    `;
  }

  let wikiHtml = "";
  if (wikiAr) {
    wikiHtml = `<a href="${escapeHtml(wikiAr)}" target="_blank" rel="noopener" class="btn btn-wiki">${icon("book")} ${t.labelWikipedia}</a>`;
  }
  if (item[15]) {
    wikiHtml += `<a href="${escapeHtml(MappingTools.getEnglishWikipediaUrl(item[15]))}" target="_blank" rel="noopener" class="btn btn-wiki">${icon("book")} ${t.labelWikipediaEn}</a>`;
    if (needsArabicArticle(item)) {
      wikiHtml += `<a href="${escapeHtml(MappingTools.getArabicTranslationUrl(item[15], nameAr))}" target="_blank" rel="noopener" class="btn btn-wiki btn-translate-ar">${icon("edit")} ${t.btnTranslateAr}</a>`;
    }
  }

  // NSI Dissolution Alert Banner
  let dissolvedHtml = "";
  if (dissolvedYear) {
    dissolvedHtml = `
      <div class="dissolved-alert-banner">
        <span>${t.dissolvedWarning} (${escapeHtml(dissolvedYear)})</span>
      </div>
    `;
  }

  // NSI Website & Social Pills
  let websiteRow = "";
  if (website) {
    const cleanWeb = website.replace(/^https?:\/\//, '').replace(/\/$/, '');
    websiteRow = `<tr><td>${t.contactWebsite}</td><td><a href="${escapeHtml(website)}" target="_blank" rel="noopener" class="external-url-link"><code>${escapeHtml(cleanWeb.length > 26 ? cleanWeb.slice(0, 24) + '...' : cleanWeb)}</code> ↗</a></td></tr>`;
  }

  let socialRow = "";
  if (socialPipe) {
    const parts = socialPipe.split("|").map(p => escapeHtml(p));
    const pills = [];
    if (parts[0]) pills.push(`<a href="https://twitter.com/${parts[0]}" target="_blank" rel="noopener" class="social-badge badge-twitter" title="Twitter: ${parts[0]}">@${parts[0]}</a>`);
    if (parts[1]) pills.push(`<a href="https://instagram.com/${parts[1]}" target="_blank" rel="noopener" class="social-badge badge-instagram" title="Instagram: ${parts[1]}">${parts[1]}</a>`);
    if (parts[2]) pills.push(`<a href="https://facebook.com/${parts[2]}" target="_blank" rel="noopener" class="social-badge badge-facebook" title="Facebook: ${parts[2]}">${parts[2]}</a>`);
    if (pills.length > 0) {
      socialRow = `<tr><td>${t.socialLinks}</td><td><div class="social-badges-wrap">${pills.join(" ")}</div></td></tr>`;
    }
  }

  const searchName = nameAr || nameEn || qid;
  const researchHtml = `
    <div class="inspector-section">
      <h3>${t.researchTitle}</h3>
      <div class="research-links">
        <a href="${MappingTools.getGoogleSearchUrl(searchName)}" target="_blank" rel="noopener">${t.searchGoogle} ↗</a>
        <a href="${MappingTools.getWikipediaSearchUrl(searchName)}" target="_blank" rel="noopener">${t.searchWikipedia} ↗</a>
        <a href="${MappingTools.getWikidataSearchUrl(searchName)}" target="_blank" rel="noopener">${t.searchWikidata} ↗</a>
      </div>
    </div>
  `;

  const isStaged = typeof BatchManager !== "undefined" && BatchManager.isStaged(qid);
  const pairState = ["missing", "candidate", "linked"][effectiveStatus];

  // Order: what it is, the evidence, the decision, then background and other tools.
  panel.innerHTML = `
    <div class="inspector-header">
      <div class="inspector-title-group">
        <h2>${escapeHtml(nameAr || nameEn || qid)}</h2>
        ${nameEn && nameAr ? `<p class="inspector-subtitle" lang="en" dir="ltr">${escapeHtml(nameEn)}</p>` : ""}
      </div>
      <div class="status-badge-container">${statusBadgeHtml}${copyLinkButtonHtml(t)}</div>
    </div>
    ${linkPairHtml(qid, effectiveStatus === 0 ? "" : effectiveOsmRef, pairState)}

    ${dissolvedHtml}
    ${candHtml}

    <div class="inspector-actions">
      ${effectiveStatus === 1 ? `
        <button id="btn-single-link-trigger" class="btn btn-direct-link" title="${t.linkSingleNow || 'Link Now (Single Changeset)'} - Shortcut: L">
          ${t.linkSingleNow} <kbd>L</kbd>
        </button>
        <button id="btn-batch-toggle-trigger" class="btn ${isStaged ? 'btn-in-batch' : 'btn-add-batch'}" title="${t.batchQueueBtn}">
          ${isStaged ? `✓ ${t.btnInBatch}` : t.btnAddToBatch}
        </button>
      ` : ""}
      ${effectiveStatus === 0 && ImportAccess.canImport() ? `<button id="btn-josm-add-node" class="btn btn-direct-link">${t.btnJosmAddNode}</button>` : ""}
      ${effectiveStatus === 2 ? `<button id="btn-wd-enrich-check" class="btn btn-wd-claim">${icon("search")} ${t.btnCheckEnrichWd}</button>` : ""}
      <button id="btn-live-verify" class="btn btn-verify">${t.btnLiveVerify}</button>
    </div>
    <div id="live-verify-result" class="verify-feedback" role="status"></div>
    ${effectiveStatus === 1 ? SuggestionFeedback.html(item) : ""}
    <div id="wd-enrich-slot"></div>

    ${mediaHtml}

    <div class="inspector-section">
      <h3>${t.wdSection}</h3>
      <table class="meta-table">
        ${p31 ? `<tr><td>${t.labelP31}</td><td>
          <div class="p31-cell">
            <span id="p31-label" class="p31-label${p31Entry ? "" : " loading"}" title="${escapeHtml(WikidataLabels.description(p31Entry, currentLang))}">${p31Entry ? escapeHtml(WikidataLabels.label(p31Entry, currentLang) || p31) : "…"}</span>
            <a href="https://www.wikidata.org/wiki/${escapeHtml(p31)}" target="_blank" rel="noopener" class="p31-qid-link"><code>${escapeHtml(p31)}</code> ↗</a>
          </div>
        </td></tr>` : ""}
        <tr><td>${t.labelCoords}</td><td><code>${lat.toFixed(5)}, ${lon.toFixed(5)}</code></td></tr>
        ${websiteRow}
        ${socialRow}
      </table>
      ${wikiHtml}
    </div>

    <div class="inspector-section">
      <div class="section-title-row">
        <h3>${t.tagProposalTitle}</h3>
        <button id="btn-copy-tags" class="btn btn-copy" title="${t.btnCopyTags}">${icon("copy")} ${t.btnCopyTags}</button>
      </div>
      <pre class="tags-code-block" id="tags-code" dir="ltr" tabindex="0">${escapeHtml(tagsLines)}</pre>
    </div>

    <div class="inspector-section">
      <h3>${t.otherTools}</h3>
      <div class="inspector-tools">
        <button id="btn-josm-zoom" class="btn" title="Shortcut: J">${t.btnJosmZoom} <kbd>J</kbd></button>
        ${effectiveStatus === 1 ? `<button id="btn-josm-tags" class="btn" title="Shortcut: T">${t.btnJosmAddTags} <kbd>T</kbd></button>` : ""}
        <a href="${MappingTools.getIdEditorUrl(lat, lon)}" target="_blank" rel="noopener" class="btn btn-id" title="Shortcut: I">${t.btnEditId} <kbd>I</kbd></a>
        <button id="btn-overpass-turbo" class="btn" title="Shortcut: O">Overpass <kbd>O</kbd></button>
        <button id="btn-add-note" class="btn">${t.btnAddNote}</button>
        <button id="btn-copy-qs" class="btn">${t.btnQuickStatements}</button>
      </div>
    </div>

    ${researchHtml}
  `;

  if (p31 && !p31Entry) {
    WikidataLabels.fetch(p31).then(entry => {
      // Ignore if the user has moved on to another feature meanwhile
      const el = document.getElementById("p31-label");
      if (!el || selectedItem !== item) return;
      el.textContent = WikidataLabels.label(entry, currentLang) || p31;
      el.title = WikidataLabels.description(entry, currentLang);
      el.classList.remove("loading");
    }).catch(() => {
      const el = document.getElementById("p31-label");
      if (el && selectedItem === item) el.style.display = "none";
    });
  }

  // Image lightbox click
  const thumb = panel.querySelector(".inspector-thumb");
  // A photo that cannot load leaves no broken image behind.
  thumb?.addEventListener("error", () => thumb.parentElement.remove());
  if (thumb && imageUrl) {
    thumb.parentElement.onclick = () => openImageLightbox(imageUrl, nameAr || nameEn, qid);
  }

  // Wire buttons
  wireCopyLinkButton(t);
  SuggestionFeedback.wire(panel, item, refreshViewAfterFeedback);
  updateUrlHash();
  document.getElementById("btn-copy-tags").onclick = () => {
    navigator.clipboard.writeText(tagsLines).then(() => {
      const b = document.getElementById("btn-copy-tags");
      b.innerText = `✓ ${t.btnCopied}`;
      setTimeout(() => { b.innerHTML = `${icon("copy")} ${t.btnCopyTags}`; }, 2000);
    });
  };

  const btnSingleLinkTrigger = document.getElementById("btn-single-link-trigger");
  if (btnSingleLinkTrigger) {
    btnSingleLinkTrigger.onclick = () => {
      window.openSingleLinkModal(effectiveOsmRef, qid, nameAr || nameEn);
    };
  }

  const btnBatchToggleTrigger = document.getElementById("btn-batch-toggle-trigger");
  if (btnBatchToggleTrigger) {
    btnBatchToggleTrigger.onclick = () => {
      window.toggleCandidateBatch(effectiveOsmRef, qid, nameAr || nameEn);
    };
  }

  document.getElementById("btn-josm-zoom").onclick = () => {
    MappingTools.josmLoadAndZoom(lat, lon, effectiveOsmRef);
  };

  const btnJosmTags = document.getElementById("btn-josm-tags");
  if (btnJosmTags) {
    btnJosmTags.onclick = () => {
      MappingTools.josmAddTags(effectiveOsmRef, qid);
    };
  }

  const btnJosmAddNode = document.getElementById("btn-josm-add-node");
  if (btnJosmAddNode) {
    btnJosmAddNode.onclick = () => {
      MappingTools.josmLoadAndZoom(lat, lon);
      navigator.clipboard.writeText(osmXml).then(() => {
        Notify.success(i18n("xmlCopied"));
      });
    };
  }

  const btnOverpassTurbo = document.getElementById("btn-overpass-turbo");
  if (btnOverpassTurbo) {
    btnOverpassTurbo.onclick = () => {
      MappingTools.openOverpassTurbo(item, tags);
    };
  }

  document.getElementById("btn-copy-qs").onclick = () => {
    const qs = MappingTools.getQuickStatements(qid, effectiveOsmRef);
    navigator.clipboard.writeText(qs).then(() => {
      Notify.success(i18n("qsCopied", { qs }));
    });
  };

  const btnWdEnrichCheck = document.getElementById("btn-wd-enrich-check");
  if (btnWdEnrichCheck) {
    btnWdEnrichCheck.onclick = async () => {
      const parsed = OsmAuth.parseOsmRef(effectiveOsmRef);
      btnWdEnrichCheck.disabled = true;
      btnWdEnrichCheck.textContent = i18n("verifying");
      try {
        const qsParams = parsed ? `?osm_type=${parsed.type}&osm_id=${parsed.id}` : "";
        const res = await fetch(`/api/v1/verify/${qid}${qsParams}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const vData = await res.json();
        if (selectedItem !== item) return;
        if (notifyUnusableEntity(vData, qid)) {
          btnWdEnrichCheck.disabled = false;
          btnWdEnrichCheck.innerHTML = `${icon("search")} ${t.btnCheckEnrichWd}`;
          return;
        }
        const enrichSlot = document.getElementById("wd-enrich-slot");
        if (enrichSlot) {
          renderWikidataEnrichCard(enrichSlot, {
            qid,
            osmType: parsed?.type || "node",
            osmId: parsed?.id || "",
            missingConstraints: vData.wikidata?.missing_constraints || [],
            unreferencedClaims: vData.wikidata?.unreferenced_osm_claims || []
          });
        }
        btnWdEnrichCheck.innerHTML = `${icon("check")} ${t.btnCheckEnrichWd}`;
      } catch (err) {
        if (selectedItem !== item) return;
        btnWdEnrichCheck.disabled = false;
        btnWdEnrichCheck.innerHTML = `${icon("search")} ${t.btnCheckEnrichWd}`;
        Notify.error(i18n("verifyFailed", { error: err.message }));
      }
    };
  }

  document.getElementById("btn-add-note").onclick = () => {
    openNoteModal(lat, lon, nameAr || nameEn, qid);
  };

  // Upgraded Multi-Candidate Live Verifier
  document.getElementById("btn-live-verify").onclick = async () => {
    const resBox = document.getElementById("live-verify-result");
    resBox.style.display = "block";
    resBox.className = "verify-feedback loading";
    resBox.innerText = t.liveVerifying;

    try {
      const result = await LiveVerifier.verifyItemLive(item);
      if (selectedItem !== item || currentMode !== "forward") return;

      if (result.status === "linked") {
        LiveVerifier.markVerifiedLocally(qid, result.ref, item[5] || item[6]);
        updateDatasetItemStatus(qid, 2, result.ref);
        refreshViewAfterPush();
        // The refresh rebuilds the panel, so the message cannot live inside it.
        Notify.success(`${t.liveFound} (OSM ID: ${result.ref})`);
      } else if (result.candidates && result.candidates.length > 0) {
        resBox.className = "verify-feedback warning";

        // Show candidates on the map with connector lines
        MapController.showCandidatesOnMap([lat, lon], result.candidates, (cand) => {
          MappingTools.josmLoadAndZoom(cand.lat, cand.lon, cand.ref);
        });

        // Render multi-candidate interactive list
        resBox.innerHTML = `
          <div class="candidates-container-inner">
            <div class="candidates-header-row">
              <strong>${t.candidateFoundMulti} (${result.candidates.length})</strong>
              <button id="btn-clear-cand-preview" class="btn-clear-preview">${t.clearCandidates}</button>
            </div>
            ${result.candidates.map((cand, idx) => {
              const ref = OsmAuth.parseOsmRef(cand.ref);
              const isStaged = typeof BatchManager !== 'undefined' && BatchManager.isStaged(qid);
              return `
                <div class="candidate-card-item" data-cand-idx="${idx}">
                  <div class="cand-card-top">
                    <span class="cand-num-badge">#${idx + 1}</span>
                    <span class="cand-name-title">${escapeHtml(cand.name)}</span>
                    <span class="cand-distance-pill">${cand.distance_m} ${t.distanceMeters}</span>
                  </div>
                  <div class="cand-meta-line">
                    <a href="https://www.openstreetmap.org/${ref.type}/${ref.id}" target="_blank" rel="noopener"><code>${escapeHtml(cand.ref)}</code> ↗</a>
                    · <span class="cand-reason-tag">${escapeHtml(cand.evidence.map(key => i18n(key)).join(" · "))}</span>
                  </div>
                  <div class="cand-button-bar">
                    <button class="btn btn-cand-mini btn-cand-direct-link" data-action="link">${icon("bolt")} ${t.linkSingleNow}</button>
                    <button class="btn btn-cand-mini ${isStaged ? 'btn-cand-in-batch' : 'btn-cand-add-batch'}" data-action="batch">${isStaged ? `✓ ${t.btnInBatch}` : `${icon("plus")} ${t.btnAddToBatch}`}</button>
                    <button class="btn btn-cand-mini" data-action="josm">${icon("target")} JOSM</button>
                    <button class="btn btn-cand-mini" data-action="josm-tags">${icon("tag")} ${t.btnJosmAddTags}</button>
                    <a href="${MappingTools.getIdEditorUrl(cand.lat, cand.lon)}" target="_blank" rel="noopener" class="btn btn-cand-mini">${icon("edit")} iD</a>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        `;

        document.getElementById("btn-clear-cand-preview").onclick = () => {
          MapController.clearCandidatesFromMap();
        };

        resBox.querySelectorAll(".candidate-card-item").forEach(card => {
          const cand = result.candidates[Number(card.dataset.candIdx)];
          const actions = {
            "link": () => window.openSingleLinkModal(cand.ref, qid, cand.name || ""),
            "batch": () => window.toggleCandidateBatch(cand.ref, qid, cand.name || ""),
            "josm": () => MappingTools.josmLoadAndZoom(cand.lat, cand.lon, cand.ref),
            "josm-tags": () => MappingTools.josmAddTags(cand.ref, qid)
          };
          card.querySelectorAll("[data-action]").forEach(btn => {
            btn.onclick = actions[btn.dataset.action];
          });
        });

      } else {
        MapController.clearCandidatesFromMap();
        resBox.className = "verify-feedback info";
        resBox.innerText = `${t.liveNotFound} ${i18n("liveNearbyChecked", { n: result.count_nearby })}`;
      }
    } catch (err) {
      resBox.className = "verify-feedback error";
      resBox.innerText = i18n("verifyFailed", { error: err.message });
    }
  };
}

/**
 * Opens the Single Link Confirmation & Improved Comment review modal.
 */
window.openSingleLinkModal = async function(osmRef, qid, featureName, callback) {
  const t = TRANSLATIONS[currentLang];

  if (!OsmAuth.isLoggedIn()) {
    const doLogin = await ConfirmDialog.ask({
      title: i18n("loginOsm"),
      message: `${t.needLoginToLink}\n\n${i18n("loginOsmNowPrompt")}`,
      confirmLabel: i18n("confirmLogin"),
    });
    if (doLogin) {
      OsmAuth.startLogin();
    }
    return;
  }

  const modal = document.getElementById("single-link-modal");
  const nameEl = document.getElementById("single-link-feature-name");
  const qidEl = document.getElementById("single-link-qid");
  const osmRefEl = document.getElementById("single-link-osmref");
  const commentInput = document.getElementById("single-link-comment-input");
  const charCountEl = document.getElementById("single-link-char-count");
  const confirmBtn = document.getElementById("btn-confirm-single-link");
  const cancelBtn = document.getElementById("btn-cancel-single-link");
  const closeBtn = document.getElementById("btn-close-single-link");

  if (!modal || !commentInput) return;

  const cleanQid = qid.startsWith("Q") ? qid : `Q${qid}`;
  if (nameEl) nameEl.innerText = featureName || cleanQid;
  if (qidEl) qidEl.innerText = cleanQid;
  if (osmRefEl) osmRefEl.innerText = osmRef;

  // Extract extra tags (like wikipedia)
  let extraTags = {};
  if (selectedItem && `Q${selectedItem[0]}` === cleanQid) {
    const wikipedia = TagGenerator.wikipediaTag(selectedItem[11], selectedItem[15]);
    if (wikipedia) extraTags.wikipedia = wikipedia;
  }

  // Pre-fill improved smart comment
  const defaultComment = OsmAuth.generateChangesetComment({
    name: featureName,
    qid: cleanQid,
    osmRef: osmRef
  }, currentCountry);

  commentInput.value = defaultComment;
  if (charCountEl) charCountEl.innerText = commentInput.value.length;

  commentInput.oninput = () => {
    if (charCountEl) charCountEl.innerText = commentInput.value.length;
  };

  // Wire preset chips
  document.querySelectorAll(".single-preset-chip").forEach(chip => {
    chip.onclick = () => {
      const preset = chip.getAttribute("data-preset");
      if (preset && !commentInput.value.includes(preset)) {
        commentInput.value = `${commentInput.value.trim()} [${preset}]`;
        if (charCountEl) charCountEl.innerText = commentInput.value.length;
      }
    };
  });

  const closeModal = () => {
    modal.style.display = "none";
  };

  if (cancelBtn) cancelBtn.onclick = closeModal;
  if (closeBtn) closeBtn.onclick = closeModal;

  if (confirmBtn) {
    const submit = async () => {
      confirmBtn.disabled = true;
      (confirmBtn.querySelector("[data-i18n]") || confirmBtn).textContent = t.linkingInProgress || "Linking...";

      try {
        const finalComment = commentInput.value.trim() || defaultComment;
        const res = await OsmAuth.linkOsmElement(osmRef, cleanQid, extraTags, finalComment, featureName, currentCountry);

        // The dialog may already be showing another item.
        if (confirmBtn.onclick === submit) closeModal();

        // Mark locally verified so it turns status 2 (Linked)
        LiveVerifier.markVerifiedLocally(cleanQid, osmRef, featureName);

        // Update in-memory item & dataset
        updateDatasetItemStatus(cleanQid, 2, osmRef);

        // Remove from batch if it was staged
        if (typeof BatchManager !== "undefined" && BatchManager.isStaged(cleanQid)) {
          BatchManager.remove(cleanQid);
        }

        // IMMEDIATELY refresh map view and counters so linked feature disappears from map
        refreshViewAfterPush();

        // The refresh rebuilds the panel, so the message cannot live inside it.
        if (res.alreadyLinked) {
          Notify.info(`${t.alreadyLinkedNotice} (${osmRef})`);
        } else {
          Notify.success(`${t.linkSuccess} #${res.changesetId}`, {
            link: { href: res.changesetUrl, label: t.viewInOsm },
          });
        }

        if (callback) callback(res);
      } catch (err) {
        console.error("Direct link error:", err);
        Notify.error(`${t.linkError} ${osmErrorText(err)}`);
      } finally {
        confirmBtn.disabled = false;
        (confirmBtn.querySelector("[data-i18n]") || confirmBtn).textContent = t.btnConfirmLinkNow || "Confirm & Upload";
      }
    };
    confirmBtn.onclick = submit;
  }

  modal.style.display = "flex";
};

/**
 * Toggles an item in or out of the Batch Changeset queue.
 */
window.toggleCandidateBatch = function(osmRef, qid, candidateName = "") {
  const cleanQid = qid.startsWith("Q") ? qid : `Q${qid}`;

  if (typeof BatchManager !== "undefined" && BatchManager.isStaged(cleanQid)) {
    BatchManager.remove(cleanQid);
  } else {
    // Determine item data from selectedItem or loadedDataset
    let itemData = selectedItem;
    if (!itemData || `Q${itemData[0]}` !== cleanQid) {
      if (loadedDataset && loadedDataset.items) {
        const raw = parseInt(cleanQid.replace(/^Q/, ""), 10);
        itemData = loadedDataset.items.find(i => i[0] === raw);
      }
    }

    if (!itemData) {
      itemData = [
        parseInt(cleanQid.replace(/^Q/, ""), 10),
        0, 0, 1, 1,
        candidateName, "", "", osmRef, "", "", "", "", "", ""
      ];
    }

    const extraTags = {};
    const wikipedia = TagGenerator.wikipediaTag(itemData[11], itemData[15]);
    if (wikipedia) extraTags.wikipedia = wikipedia;

    if (typeof BatchManager !== "undefined") {
      BatchManager.add(itemData, osmRef, candidateName, extraTags, currentCountry);
    }
  }

  // Refresh inspector view if this item is currently selected
  if (selectedItem && `Q${selectedItem[0]}` === cleanQid) {
    selectItem(selectedItem);
  }
};

/**
 * Backward compatibility alias for handleDirectLink.
 */
window.handleDirectLink = function(osmRef, qid, featureName, callback) {
  window.openSingleLinkModal(osmRef, qid, featureName, callback);
};

function openImageLightbox(imageUrl, title, qid) {
  const modal = document.getElementById("image-lightbox-modal");
  const imgEl = document.getElementById("lightbox-img");
  const captionEl = document.getElementById("lightbox-caption");
  const commonsLink = document.getElementById("lightbox-commons-link");

  if (!modal || !imgEl) return;

  // Clean URL to high resolution if thumbnail
  const highResUrl = imageUrl ? imageUrl.split("?")[0] : "";
  imgEl.src = highResUrl;
  imgEl.alt = title ? `${title} (${qid})` : "Enlarged preview";
  if (captionEl) captionEl.innerText = `${title} (${qid})`;

  if (commonsLink) {
    // If it's a commons file URL, extract file title
    const filename = highResUrl.substring(highResUrl.lastIndexOf("/") + 1);
    commonsLink.href = filename
      ? `https://commons.wikimedia.org/wiki/File:${filename}`
      : `https://www.wikidata.org/wiki/${qid}`;
  }

  modal.style.display = "flex";
}

function openNoteModal(lat, lon, name, qid) {
  const modal = document.getElementById("note-modal");
  const coordsEl = document.getElementById("note-coords");
  const textInput = document.getElementById("note-text-input");
  if (!modal || !textInput) return;

  coordsEl.innerText = `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
  textInput.value = i18n("noteDefaultText", { name, qid });

  modal.style.display = "flex";

  const submitBtn = document.getElementById("btn-submit-note-confirm");
  const submit = async () => {
    const text = textInput.value.trim();
    if (!text) return;
    // A note is public at once; a second click must not post it twice.
    submitBtn.disabled = true;
    try {
      await OsmAuth.submitNote(lat, lon, text);
      Notify.success(i18n("noteSuccess"));
      // The dialog may already be showing another place.
      if (submitBtn.onclick === submit) modal.style.display = "none";
    } catch (err) {
      Notify.error(i18n("noteFailed", { error: osmErrorText(err) }));
    } finally {
      submitBtn.disabled = false;
    }
  };
  submitBtn.onclick = submit;

  document.getElementById("btn-cancel-note").onclick = () => {
    modal.style.display = "none";
  };
}

function updateAuthUI() {
  const t = TRANSLATIONS[currentLang];

  // 1. OSM Auth State
  const user = OsmAuth.getUserName();
  const loginBtn = document.getElementById("btn-osm-login");
  const userLabel = document.getElementById("osm-user-badge");

  if (user) {
    if (loginBtn) {
      loginBtn.innerText = t.logoutOsm;
      loginBtn.onclick = () => {
        const wasImporter = ImportAccess.canImport();
        OsmAuth.logout();
        ImportAccess.reset();
        if (wasImporter) {
          // The full dataset (with missing items) is in memory: reload to drop it
          window.location.reload();
          return;
        }
        updateAuthUI();
      };
    }
    if (userLabel) {
      userLabel.style.display = "inline-flex";
      userLabel.innerText = `${t.loggedInAs} ${user}`;
    }
  } else {
    if (loginBtn) {
      loginBtn.innerText = t.loginOsm;
      loginBtn.onclick = () => OsmAuth.startLogin();
    }
    if (userLabel) userLabel.style.display = "none";
  }

  // 2. Wikidata Auth State
  const wdUser = typeof WikidataAuth !== "undefined" ? WikidataAuth.getUser() : null;
  const wdLoginBtn = document.getElementById("btn-wd-login");
  const wdUserLabel = document.getElementById("wd-user-badge");

  if (wdUser && typeof WikidataAuth !== "undefined" && WikidataAuth.isAuthenticated()) {
    if (wdLoginBtn) {
      wdLoginBtn.innerText = t.logoutWd;
      wdLoginBtn.onclick = () => {
        WikidataAuth.logout();
        updateAuthUI();
      };
    }
    if (wdUserLabel) {
      wdUserLabel.style.display = "inline-flex";
      wdUserLabel.innerText = `${wdUser.username || "Wikidata"}`;
    }
  } else {
    if (wdLoginBtn) {
      wdLoginBtn.innerText = t.loginWd;
      wdLoginBtn.onclick = () => WikidataAuth.startLogin();
    }
    if (wdUserLabel) wdUserLabel.style.display = "none";
  }
  updateAuthHint();
}

function setLanguage(lang) {
  currentLang = lang;
  localStorage.setItem("osm_wd_lang", lang);
  document.documentElement.lang = lang;
  document.documentElement.dir = lang === "ar" ? "rtl" : "ltr";

  const t = TRANSLATIONS[lang];
  document.title = t.docTitle;

  // Translate all marked data-i18n elements
  document.querySelectorAll("[data-i18n]").forEach(el => {
    const key = el.getAttribute("data-i18n");
    if (t[key]) el.innerText = t[key];
  });
  // Attributes: one language at a time (screen readers read "AR / EN" strings twice).
  for (const [dataAttr, attr] of [["data-i18n-aria", "aria-label"], ["data-i18n-title", "title"], ["data-i18n-placeholder", "placeholder"]]) {
    document.querySelectorAll(`[${dataAttr}]`).forEach(el => {
      const key = el.getAttribute(dataAttr);
      if (t[key]) el.setAttribute(attr, t[key]);
    });
  }

  // Placeholder translations
  const searchInput = document.getElementById("search-input");
  if (searchInput) searchInput.placeholder = t.searchPlaceholder;

  const langBtn = document.getElementById("btn-toggle-lang");
  if (langBtn) langBtn.innerText = t.langLabel;
  localizeCountryOptions();

  // The data-i18n pass above resets the auth button to "login"; restore the real login/logout state
  updateAuthUI();
  renderDataFreshness();
  if (summaryData) renderSummaryStats();
  renderArabicWorklist();
  if (loadedDataset || loadedReverseDataset) updateWorkspaceChrome();

  if (selectedItem) {
    const select = currentMode === "reverse" ? selectReverseItem : selectItem;
    select(selectedItem, null, true);
  }
}

function setupViewportStatsListener() {
  const mapInstance = MapController.getMap();
  if (!mapInstance) return;

  // Run viewport recalculation ONLY after movement finishes
  mapInstance.on("moveend", scheduleViewportStats);
  mapInstance.on("zoomend", scheduleViewportStats);
}

const ARABIC_INDIC_DIGITS = "٠١٢٣٤٥٦٧٨٩";
const PERSIAN_DIGITS = "۰۱۲۳۴۵۶۷۸۹";
const NAMED_KEY = /^[A-Z][A-Za-z0-9]+$/;

function shortcutKey(e) {
  if (!e) return "";
  const key = e.key || "";
  if (NAMED_KEY.test(key)) return key;
  if (key === "?" || key === "؟") return "?";

  const lower = key.toLowerCase();
  if (/^[a-z0-9]$/.test(lower)) return lower;

  let digit = ARABIC_INDIC_DIGITS.indexOf(key);
  if (digit < 0) digit = PERSIAN_DIGITS.indexOf(key);
  if (key.length === 1 && digit >= 0) return String(digit);

  const code = e.code || "";
  const letter = code.match(/^Key([A-Z])$/);
  if (letter) return letter[1].toLowerCase();

  const number = code.match(/^(?:Digit|Numpad)(\d)$/);
  if (number) return number[1];

  if (code === "Slash" && e.shiftKey) return "?";
  if (code === "BracketLeft") return "[";
  if (code === "BracketRight") return "]";

  return lower;
}

if (typeof window !== "undefined") {
  window.shortcutKey = shortcutKey;
}

function setupKeyboardShortcuts() {
  window.addEventListener("keydown", (e) => {
    const key = shortcutKey(e);

    // Escape -> Close any open modal, also from a text field inside it
    if (key === "Escape") {
      if (e.isComposing) return;
      document.querySelectorAll(".modal-overlay").forEach(m => m.style.display = "none");
      return;
    }

    // Leave browser shortcuts (Ctrl+P, Cmd+L) alone; AltGr also reports Ctrl but types characters.
    if ((e.ctrlKey || e.metaKey) && !e.getModifierState("AltGraph")) return;

    // Ignore keystrokes if the user is typing in an input or textarea
    const activeEl = document.activeElement;
    if (activeEl && (activeEl.tagName === "INPUT" || activeEl.tagName === "TEXTAREA" || activeEl.tagName === "SELECT")) {
      return;
    }

    // '?' -> Open/Close shortcuts modal
    const shortcutsModal = document.getElementById("shortcuts-modal");
    if (key === "?" && shortcutsModal?.style.display === "flex") {
      e.preventDefault();
      shortcutsModal.style.display = "none";
      return;
    }

    // Nothing behind an open dialog reacts, and no second dialog opens under it.
    if ([...document.querySelectorAll(".modal-overlay")].some(m => m.style.display === "flex")) return;

    if (key === "?") {
      e.preventDefault();
      if (shortcutsModal) shortcutsModal.style.display = "flex";
      return;
    }

    // 'b' or 'B' -> Open Changeset Batch modal
    if (key === "b" || key === "B") {
      e.preventDefault();
      if (typeof BatchManager !== "undefined") BatchManager.openModal();
      return;
    }

    // 'h' or 'H' -> Open Changeset History page modal
    if (key === "h" || key === "H") {
      e.preventDefault();
      if (typeof HistoryManager !== "undefined") HistoryManager.openModal();
      return;
    }

    // '[' or ']' -> Cycle Basemap
    if (key === "[" || key === "]") {
      e.preventDefault();
      const bms = MapController.BASEMAP_ORDER;
      const activeBtn = document.querySelector(".basemap-btn.active");
      const current = activeBtn ? activeBtn.getAttribute("data-bm") : "streets";
      const nextIdx = (bms.indexOf(current) + (key === "]" ? 1 : bms.length - 1)) % bms.length;
      const targetBm = bms[nextIdx];
      document.querySelectorAll(".basemap-btn").forEach(b => {
        setPressed(b, b.getAttribute("data-bm") === targetBm);
      });
      MapController.switchBasemap(targetBm);
      return;
    }

    // 'n' / 'p' -> next / previous item needing review; works before anything is selected
    if (key === "n" || key === "N" || key === "p" || key === "P") {
      e.preventDefault();
      stepItem(key === "n" || key === "N" ? 1 : -1);
      return;
    }

    // Feature-specific shortcuts
    if (currentMode === "reverse") {
      // selectReverseItem() stores the reverse item in selectedItem / selectedItemIndex
      if (!selectedItem) return;
      const lat = selectedItem.osm?.lat || selectedItem.wikidata?.lat;
      const lon = selectedItem.osm?.lon || selectedItem.wikidata?.lon;
      const osmRef = selectedItem.osm_type && selectedItem.osm_id ? `${selectedItem.osm_type}${selectedItem.osm_id}` : "";
      const qid = selectedItem.qid || "";

      if (key === "j" || key === "J") {
        e.preventDefault();
        MappingTools.josmLoadAndZoom(lat, lon, osmRef);
      } else if (key === "i" || key === "I") {
        e.preventDefault();
        window.open(MappingTools.getIdEditorUrl(lat, lon, osmRef), "_blank");
      } else if (key === "t" || key === "T") {
        e.preventDefault();
        // The item of a brand_tags finding is the brand, which does not belong in wikidata=*
        if (osmRef && qid && selectedItem.kind !== "brand_tags") {
          MappingTools.josmAddTags(osmRef, qid);
        }
      }
      return;
    }

    if (!selectedItem) return;

    const lat = selectedItem[1];
    const lon = selectedItem[2];
    const qid = `Q${selectedItem[0]}`;
    const osmRef = selectedItem[8] || "";

    if (key === "j" || key === "J") {
      e.preventDefault();
      MappingTools.josmLoadAndZoom(lat, lon, osmRef);
    } else if (key === "l" || key === "L") {
      e.preventDefault();
      const btnDirectLink = document.getElementById("btn-single-link-trigger") || document.getElementById("btn-direct-link");
      if (btnDirectLink) {
        btnDirectLink.click();
      } else {
        Notify.info(i18n("directLinkUnavailable"));
      }
    } else if (key === "t" || key === "T") {
      e.preventDefault();
      if (osmRef) {
        MappingTools.josmAddTags(osmRef, qid);
      } else {
        Notify.info(i18n("noCandidateToTag"));
      }
    } else if (key === "i" || key === "I") {
      e.preventDefault();
      window.open(MappingTools.getIdEditorUrl(lat, lon), "_blank");
    } else if (key === "o" || key === "O") {
      e.preventDefault();
      const btnOp = document.getElementById("btn-overpass-turbo");
      if (btnOp) btnOp.click();
    } else if (key === "v" || key === "V") {
      e.preventDefault();
      const btnVerify = document.getElementById("btn-live-verify");
      if (btnVerify) btnVerify.click();
    }
  });
}

function setupEventListeners() {
  // Country Selector
  const countrySelect = document.getElementById("country-select");
  if (countrySelect) {
    countrySelect.addEventListener("change", (e) => {
      loadCountry(e.target.value);
    });
  }

  // Language Toggle
  const langBtn = document.getElementById("btn-toggle-lang");
  if (langBtn) {
    langBtn.addEventListener("click", () => {
      setLanguage(currentLang === "ar" ? "en" : "ar");
    });
  }

  // Search Input with Debounce
  const searchInput = document.getElementById("search-input");
  let searchTimer = null;
  if (searchInput) {
    searchInput.addEventListener("input", (e) => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        searchQuery = e.target.value;
        if (currentMode === "reverse") {
          applyReverseFilters();
        } else {
          applyFilters();
        }
      }, 250);
    });
  }

  // Viewport Stats Toggle Button
  const btnToggleVp = document.getElementById("btn-toggle-viewport-stats");
  if (btnToggleVp) {
    btnToggleVp.addEventListener("click", () => {
      viewportStatsEnabled = !viewportStatsEnabled;
      setPressed(btnToggleVp, viewportStatsEnabled);
      if (viewportStatsEnabled) {
        computeViewportStats();
      } else {
        ["stat-total-inview", "stat-missing-inview", "stat-candidates-inview", "stat-linked-inview"].forEach(id => {
          const el = document.getElementById(id);
          if (el) el.style.display = "none";
        });
      }
    });
  }

  // Quality Filter Chips
  const chipWiki = document.getElementById("chip-wiki");
  if (chipWiki) {
    chipWiki.addEventListener("click", () => {
      filterHasWiki = !filterHasWiki;
      setPressed(chipWiki, filterHasWiki);
      applyFilters();
    });
  }

  const chipMissingAr = document.getElementById("chip-missing-ar");
  if (chipMissingAr) {
    chipMissingAr.addEventListener("click", () => {
      filterMissingAr = !filterMissingAr;
      setPressed(chipMissingAr, filterMissingAr);
      applyFilters();
    });
  }
  document.getElementById("ar-worklist")?.addEventListener("toggle", renderArabicWorklist);

  const chipPhoto = document.getElementById("chip-photo");
  if (chipPhoto) {
    chipPhoto.addEventListener("click", () => {
      filterHasPhoto = !filterHasPhoto;
      setPressed(chipPhoto, filterHasPhoto);
      applyFilters();
    });
  }

  const chipDemolished = document.getElementById("chip-demolished");
  if (chipDemolished) {
    chipDemolished.addEventListener("click", () => {
      filterHideDemolished = !filterHideDemolished;
      setPressed(chipDemolished, filterHideDemolished);
      applyFilters();
    });
  }

  const chipMosques = document.getElementById("chip-mosques");
  if (chipMosques) {
    chipMosques.addEventListener("click", () => {
      filterHideMosques = !filterHideMosques;
      setPressed(chipMosques, filterHideMosques);
      applyFilters();
    });
  }

  const chipHideLinked = document.getElementById("chip-hide-linked");
  if (chipHideLinked) {
    chipHideLinked.addEventListener("click", () => {
      filterHideLinked = !filterHideLinked;
      setPressed(chipHideLinked, filterHideLinked);
      applyFilters();
    });
  }

  // Status Filter Buttons
  document.querySelectorAll(".status-filter-btn").forEach(btn => {
    btn.addEventListener("click", (e) => {
      document.querySelectorAll(".status-filter-btn").forEach(b => setPressed(b, b === btn));
      const val = btn.getAttribute("data-status");
      activeStatusFilter = val === "all" ? "all" : parseInt(val);
      applyFilters();
    });
  });

  // Category Checkboxes
  document.querySelectorAll(".cat-checkbox").forEach(cb => {
    cb.addEventListener("change", () => {
      const catId = parseInt(cb.getAttribute("data-cat"));
      if (cb.checked) {
        activeCategoryFilters.add(catId);
      } else {
        activeCategoryFilters.delete(catId);
      }
      applyFilters();
    });
  });

  // Basemap Switcher
  document.querySelectorAll(".basemap-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".basemap-btn").forEach(b => setPressed(b, b === btn));
      MapController.switchBasemap(btn.getAttribute("data-bm"));
    });
  });

  const btnCloseInspector = document.getElementById("btn-close-inspector");
  if (btnCloseInspector) btnCloseInspector.onclick = closeInspector;

  // Shortcuts Modal
  const btnShortcuts = document.getElementById("btn-shortcuts-modal");
  const shortcutsModal = document.getElementById("shortcuts-modal");
  const btnCloseShortcuts = document.getElementById("btn-close-shortcuts");
  if (btnShortcuts && shortcutsModal) {
    btnShortcuts.onclick = () => shortcutsModal.style.display = "flex";
  }
  if (btnCloseShortcuts && shortcutsModal) {
    btnCloseShortcuts.onclick = () => shortcutsModal.style.display = "none";
  }

  // About & Community / DWG Modal
  const btnAbout = document.getElementById("btn-about-modal");
  const linkDwg = document.getElementById("link-open-dwg-policy");
  const aboutModal = document.getElementById("about-modal");
  const btnCloseAbout = document.getElementById("btn-close-about");
  const openAbout = () => {
    aboutModal.style.display = "flex";
    if (typeof ProgressChart !== "undefined") {
      ProgressChart.show({ t: TRANSLATIONS[currentLang], lang: currentLang, countries: summaryData ? summaryData.countries : {} });
    }
  };
  if (btnAbout && aboutModal) {
    btnAbout.onclick = openAbout;
  }
  if (linkDwg && aboutModal) {
    linkDwg.onclick = (e) => {
      e.preventDefault();
      openAbout();
    };
  }
  if (btnCloseAbout && aboutModal) {
    btnCloseAbout.onclick = () => aboutModal.style.display = "none";
  }

  // Lightbox Modal
  const lightboxModal = document.getElementById("image-lightbox-modal");
  const btnCloseLightbox = document.getElementById("btn-close-lightbox");
  if (btnCloseLightbox && lightboxModal) {
    btnCloseLightbox.onclick = () => lightboxModal.style.display = "none";
  }

  // Export Tools
  const exportMrBtn = document.getElementById("btn-export-mr");
  if (exportMrBtn) {
    exportMrBtn.addEventListener("click", () => {
      if (!ImportAccess.canImport()) return;
      MappingTools.exportMapRoulette(filteredItems, currentCountry.toUpperCase());
    });
  }

  const exportJosmBtn = document.getElementById("btn-export-josm-presets");
  if (exportJosmBtn) {
    exportJosmBtn.addEventListener("click", () => {
      if (!ImportAccess.canImport() || !filteredItems || filteredItems.length === 0) {
        Notify.info(i18n("noItemsToExport"));
        return;
      }
      MappingTools.exportJosmPresets(filteredItems, currentCountry.toUpperCase());
    });
  }

  const exportCsvBtn = document.getElementById("btn-export-csv");
  if (exportCsvBtn) {
    exportCsvBtn.addEventListener("click", () => {
      MappingTools.exportCsv(filteredItems, currentCountry.toUpperCase());
    });
  }

  // Mode Switcher
  const btnModeForward = document.getElementById("btn-mode-forward");
  const btnModeReverse = document.getElementById("btn-mode-reverse");
  if (btnModeForward) {
    btnModeForward.addEventListener("click", () => switchMode("forward"));
  }
  if (btnModeReverse) {
    btnModeReverse.addEventListener("click", () => switchMode("reverse"));
  }

  // Reverse Kind Filter Buttons
  document.querySelectorAll(".reverse-filter-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      activeReverseKind = btn.getAttribute("data-kind") || "all";
      applyReverseFilters();
      updateUrlHash();
    });
  });

  // Reverse Confidence Chips
  ["high", "med", "low"].forEach(lvl => {
    const chip = document.getElementById(`chip-rev-${lvl}`);
    if (chip) {
      chip.addEventListener("click", () => {
        const tier = chip.dataset.conf; // "medium" on #chip-rev-med
        const on = !activeReverseConfidence.has(tier);
        if (on) activeReverseConfidence.add(tier);
        else activeReverseConfidence.delete(tier);
        setPressed(chip, on);
        applyReverseFilters();
      });
    }
  });

  // QuickStatements Batch Export Button
  const btnExportQsBatch = document.getElementById("btn-export-qs-batch");
  if (btnExportQsBatch) {
    btnExportQsBatch.addEventListener("click", async () => {
      if (!filteredReverseItems || filteredReverseItems.length === 0) {
        Notify.info(i18n("noReverseItemsToExport"));
        return;
      }
      const qsText = MappingTools.generateQuickStatementsBatch(filteredReverseItems);
      if (!qsText || qsText.trim() === "") {
        Notify.info(i18n("noBacklinkItems"));
        return;
      }
      try {
        await navigator.clipboard.writeText(qsText);
        const count = qsText.trim().split("\n").length;
        Notify.success(i18n("qsBatchCopied", { count }), {
          link: { href: "https://quickstatements.toolforge.org/", label: i18n("openQuickStatements") },
        });
      } catch (err) {
        console.error("Clipboard write error:", err);
        // Fallback prompt for copying
        window.prompt(i18n("copyQsPrompt"), qsText);
      }
    });
  }
}

function parseUrlHash() {
  const hash = window.location.hash.replace(/^#/, "");
  if (!hash) return;
  const params = new URLSearchParams(hash);
  const qid = (params.get("qid") || "").trim();
  if (qid && qid.length <= 40) {
    const osm = (params.get("osm") || "").trim().toLowerCase();
    pendingDeepLink = { qid, osm: /^[nwr]\d+$/.test(osm) ? osm : "" };
  }
  const m = params.get("mode");
  if (m === "reverse" || m === "forward") {
    currentMode = m;
  }
  const c = params.get("country");
  if (c && ["sa", "ae", "kw", "qa", "bh", "om"].includes(c.toLowerCase())) {
    currentCountry = c.toLowerCase();
  }
  const kind = params.get("kind");
  if (kind) {
    activeReverseKind = kind;
  }
}

/** The hash parameters describing the current view, including the selected item. */
function currentHashParams() {
  const params = new URLSearchParams();
  if (currentMode === "reverse") {
    params.set("mode", "reverse");
  }
  params.set("country", currentCountry);
  if (currentMode === "reverse") {
    if (activeReverseKind !== "all") params.set("kind", activeReverseKind);
    // Reverse items are objects; a QID can appear on several OSM elements, so add the element.
    if (selectedItem && !Array.isArray(selectedItem) && selectedItem.qid) {
      params.set("qid", selectedItem.qid);
      if (selectedItem.osm_type && selectedItem.osm_id) params.set("osm", `${selectedItem.osm_type}${selectedItem.osm_id}`);
    }
  } else if (Array.isArray(selectedItem)) {
    params.set("qid", `Q${selectedItem[0]}`);
  }
  return params;
}

function updateUrlHash() {
  window.history.replaceState(null, "", `#${currentHashParams().toString()}`);
}

/** Absolute link to the current view and selected item. */
function itemShareUrl() {
  return `${window.location.origin}${window.location.pathname}#${currentHashParams().toString()}`;
}

function copyLinkButtonHtml(t) {
  const label = escapeHtml(t.btnCopyItemLink || "Copy link");
  return `<button type="button" id="btn-copy-item-link" class="btn-copy-link" title="${label}" aria-label="${label}">${icon("link")}</button>`;
}

async function ensureWikidataLogin() {
  if (typeof WikidataAuth !== "undefined" && WikidataAuth.isAuthenticated()) return true;
  const wantLogin = await ConfirmDialog.ask({
    title: i18n("loginWd"),
    message: i18n("wdLoginPrompt"),
    confirmLabel: i18n("confirmLogin"),
  });
  if (wantLogin && typeof WikidataAuth !== "undefined") {
    WikidataAuth.startLogin();
  }
  return false;
}

/**
 * Renders an inline Wikidata Enrichment card inside `#wd-enrich-slot`: buttons for OSM references
 * (P248/P854/P813) and a guided search picker for P131 (located in the administrative territorial entity).
 * Missing coordinates only get a note: OSM's (ODbL) may not be copied to Wikidata (CC0).
 */
function renderWikidataEnrichCard(container, opts) {
  const t = TRANSLATIONS[currentLang] || TRANSLATIONS.en;
  const { qid, osmType, osmId } = opts;
  const missing = [...(opts.missingConstraints || [])];
  const unref = [...(opts.unreferencedClaims || [])];

  if (missing.length === 0 && unref.length === 0) {
    container.innerHTML = `
      <div class="wd-enrich-card wd-enrich-card--ok">
        <div class="wd-enrich-header">${icon("check")} ${escapeHtml(t.wdEnrichAllGood)}</div>
      </div>
    `;
    return;
  }

  const needsP625 = missing.includes("P625");
  const needsP131 = missing.includes("P131");

  const refButtonsHtml = unref.map((u, idx) => `
    <div class="wd-enrich-row" data-unref-idx="${idx}">
      <span class="wd-enrich-label">${escapeHtml(i18n("wdUnrefClaim", { prop: u.property, id: u.osm_id }))}</span>
      <button type="button" class="btn rv-btn btn-wd-claim wd-btn-add-ref" data-idx="${idx}">
        ${icon("plus")} ${escapeHtml(t.btnAddOsmRef)}
      </button>
    </div>
  `).join("");

  const p625Html = needsP625 ? `
    <div class="wd-enrich-row" id="wd-enrich-p625-row">
      <span class="wd-enrich-label">${escapeHtml(t.wdMissingP625)}. ${escapeHtml(t.wdP625Hint)}</span>
    </div>
  ` : "";

  const p131Html = needsP131 ? `
    <div class="wd-enrich-p131" id="wd-enrich-p131-row">
      <div class="wd-enrich-label">${escapeHtml(t.wdMissingP131)}</div>
      <div class="wd-p131-search-row">
        <input type="text" id="wd-p131-query" class="wd-p131-input" placeholder="${escapeHtml(t.wdP131Placeholder)}" />
        <button type="button" id="wd-p131-search-btn" class="btn rv-btn rv-btn-ghost">${icon("search")} ${escapeHtml(t.btnSearchP131)}</button>
      </div>
      <div id="wd-p131-results" class="wd-p131-results"></div>
    </div>
  ` : "";

  container.innerHTML = `
    <div class="wd-enrich-card">
      <div class="wd-enrich-header">${icon("bolt")} ${escapeHtml(t.wdEnrichTitle)}</div>
      ${refButtonsHtml}
      ${p625Html}
      ${p131Html}
    </div>
  `;

  container.querySelectorAll(".wd-btn-add-ref").forEach(btn => {
    btn.addEventListener("click", async () => {
      if (!(await ensureWikidataLogin())) return;
      const u = unref[Number(btn.dataset.idx)];
      btn.disabled = true;
      btn.textContent = i18n("wdAdding");
      try {
        await WikidataEdit.attachReferenceToStatement(qid, u.statement_id, u.osm_type, u.osm_id, null, {
          maxlag: WikidataEdit.MAXLAG_INTERACTIVE_SECONDS
        });
        window.dispatchEvent(new CustomEvent("osm-history-updated"));
        Notify.success(i18n("wdRefAdded", { qid }));
        const row = container.querySelector(`[data-unref-idx="${btn.dataset.idx}"]`);
        if (row) row.remove();
      } catch (err) {
        btn.disabled = false;
        btn.innerHTML = `${icon("plus")} ${escapeHtml(t.btnAddOsmRef)}`;
        Notify.error(i18n("wdRefFailed", { qid, error: err.message }));
      }
    });
  });

  const p131Input = container.querySelector("#wd-p131-query");
  const p131SearchBtn = container.querySelector("#wd-p131-search-btn");
  const p131Results = container.querySelector("#wd-p131-results");
  if (p131Input && p131SearchBtn && p131Results) {
    const runSearch = async () => {
      const q = p131Input.value.trim();
      if (!q) return;
      p131SearchBtn.disabled = true;
      p131Results.innerHTML = `<div class="wd-p131-status">${escapeHtml(t.verifying)}</div>`;
      try {
        const hits = await WikidataEdit.searchAdminEntities(q, currentLang);
        if (hits.length === 0) {
          p131Results.innerHTML = `<div class="wd-p131-status">${escapeHtml(t.wdP131NoResults)}</div>`;
        } else {
          p131Results.innerHTML = hits.map(h => `
            <div class="wd-p131-hit">
              <div class="wd-p131-hit-info">
                <strong>${escapeHtml(h.label)}</strong> <code>${escapeHtml(h.id)}</code>
                ${h.description ? `<div class="wd-p131-hit-desc">${escapeHtml(h.description)}</div>` : ""}
              </div>
              <button type="button" class="btn rv-btn btn-wd-claim wd-btn-pick-p131" data-p131="${escapeHtml(h.id)}">
                ${escapeHtml(t.btnAddP131)}
              </button>
            </div>
          `).join("");
          p131Results.querySelectorAll(".wd-btn-pick-p131").forEach(pickBtn => {
            pickBtn.addEventListener("click", async () => {
              if (!(await ensureWikidataLogin())) return;
              const p131Qid = pickBtn.dataset.p131;
              pickBtn.disabled = true;
              pickBtn.textContent = i18n("wdAdding");
              try {
                await WikidataEdit.addAdminEntityStatement(qid, p131Qid, osmType || "node", osmId || "", null, {
                  maxlag: WikidataEdit.MAXLAG_INTERACTIVE_SECONDS
                });
                window.dispatchEvent(new CustomEvent("osm-history-updated"));
                Notify.success(i18n("wdP131Added", { qid, p131: p131Qid }));
                const row = container.querySelector("#wd-enrich-p131-row");
                if (row) row.remove();
              } catch (err) {
                pickBtn.disabled = false;
                pickBtn.textContent = t.btnAddP131;
                Notify.error(i18n("wdP131Failed", { qid, error: err.message }));
              }
            });
          });
        }
      } catch (err) {
        p131Results.innerHTML = `<div class="wd-p131-status">${escapeHtml(err.message)}</div>`;
      } finally {
        p131SearchBtn.disabled = false;
      }
    };
    p131SearchBtn.addEventListener("click", runSearch);
    p131Input.addEventListener("keydown", e => {
      if (e.key === "Enter") {
        e.preventDefault();
        runSearch();
      }
    });
  }
}

function wireCopyLinkButton(t) {
  const btn = document.getElementById("btn-copy-item-link");
  if (!btn) return;
  btn.onclick = async () => {
    const url = itemShareUrl();
    try {
      await navigator.clipboard.writeText(url);
      btn.textContent = "✓";
      btn.classList.add("is-copied");
      btn.setAttribute("aria-label", t.btnCopied);
      setTimeout(() => {
        btn.innerHTML = icon("link");
        btn.classList.remove("is-copied");
        btn.setAttribute("aria-label", t.btnCopyItemLink);
      }, 2000);
    } catch {
      // Clipboard blocked (e.g. insecure context): let the user copy it by hand.
      window.prompt(t.btnCopyItemLink, url);
    }
  };
}

/** Selects the item named by a shared link, or explains why it is not shown. */
function applyPendingDeepLink() {
  const link = pendingDeepLink;
  pendingDeepLink = null;
  if (!link) return;

  if (currentMode === "reverse") {
    const items = (loadedReverseDataset && loadedReverseDataset.items) || [];
    const sameQid = items.filter((it) => it.qid === link.qid);
    const match = sameQid.find((it) => link.osm && `${it.osm_type}${it.osm_id}` === link.osm) || sameQid[0];
    if (match) {
      selectReverseItem(match);
      return;
    }
  } else if (/^Q\d+$/i.test(link.qid)) {
    const num = parseInt(link.qid.slice(1), 10);
    const match = loadedDataset && loadedDataset.items ? loadedDataset.items.find((it) => it[0] === num) : null;
    if (match) {
      selectItem(match);
      return;
    }
  }

  // Not in the loaded dataset. In forward mode without import access this is most likely a
  // "missing" item, which only approved importers can see.
  const t = TRANSLATIONS[currentLang];
  const restricted = currentMode !== "reverse" && !ImportAccess.canImport();
  const panel = document.getElementById("inspector-content");
  if (!panel) return;
  const box = document.createElement("div");
  box.className = "empty-state deep-link-notice";
  box.setAttribute("role", "status");
  const title = document.createElement("h4");
  title.textContent = restricted ? t.deepLinkRestrictedTitle : t.deepLinkNotFoundTitle;
  const body = document.createElement("p");
  body.textContent = (restricted ? t.deepLinkRestricted : t.deepLinkNotFound)
    .replace("{qid}", link.qid)
    .replace("{country}", currentCountry.toUpperCase());
  box.append(title, body);
  panel.textContent = "";
  panel.appendChild(box);
}

/**
 * Updates an item's status in loadedDataset.items and selectedItem.
 */
function updateDatasetItemStatus(qid, newStatus, osmRef = "") {
  const cleanQid = qid.startsWith("Q") ? qid : `Q${qid}`;
  const rawQid = parseInt(cleanQid.replace(/^Q/, ""), 10);

  if (loadedDataset && loadedDataset.items) {
    const found = loadedDataset.items.find(it => it[0] === rawQid);
    if (found) {
      // Keep the dataset status so summary counters can be adjusted against the static summary.json
      if (found.originalStatus === undefined) found.originalStatus = found[4];
      found[4] = newStatus;
      if (osmRef) found[8] = osmRef;
    }
  }

  if (selectedItem && `Q${selectedItem[0]}` === cleanQid) {
    if (selectedItem.originalStatus === undefined) selectedItem.originalStatus = selectedItem[4];
    selectedItem[4] = newStatus;
    if (osmRef) selectedItem[8] = osmRef;
  }
}

/**
 * Refreshes the application view immediately after an OSM push (single or batch).
 * Clears connector lines, updates counters, re-filters items (so linked items disappear from map),
 * and refreshes the inspector state.
 */
function refreshViewAfterPush() {
  // A batch can be uploaded from Reverse QA, where the forward map and counters are not on screen.
  if (currentMode === "reverse") {
    applyReverseFilters();
    renderReverseSummaryStats();
    return;
  }
  MapController.clearCandidatesFromMap();
  renderSummaryStats();
  applyFilters();
  if (selectedItem) {
    selectItem(selectedItem, null, true);
  }
  if (viewportStatsEnabled) {
    computeViewportStats();
  }
}

// Global Window Exports
window.loadedDataset = loadedDataset;
window.selectedItem = selectedItem;
window.applyFilters = applyFilters;
window.renderSummaryStats = renderSummaryStats;
window.selectItem = selectItem;
window.updateDatasetItemStatus = updateDatasetItemStatus;
window.refreshViewAfterPush = refreshViewAfterPush;

