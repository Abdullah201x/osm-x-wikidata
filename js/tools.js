/**
 * Power-User Mapping Tools Suite.
 * Handles JOSM Remote Control (8111), iD Editor, QuickStatements,
 * and MapRoulette / CSV exports.
 */

/**
 * Escapes text for safe interpolation into HTML (element content or quoted attributes).
 * Names come from Wikidata and live OSM data, so they must never be injected raw.
 */
function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Returns the URL only if it uses http(s); blocks javascript: and similar schemes.
 */
function safeUrl(url) {
  const s = String(url || "").trim();
  return /^https?:\/\//i.test(s) ? s : "";
}

/**
 * safeUrl() for Wikimedia images. Wikidata P18 values arrive as
 * http://commons.wikimedia.org/...; the CSP img-src only allows https, so upgrade them.
 */
function commonsImageUrl(url) {
  return safeUrl(url).replace(/^http:\/\/(commons|upload)\.wikimedia\.org\//i, (m, host) => `https://${host.toLowerCase()}.wikimedia.org/`);
}

/**
 * Markup for an icon from the inline SVG sprite in index.html (#i-<name>).
 * Decorative only: the surrounding text carries the meaning.
 */
function icon(name) {
  return `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;
}

/**
 * The two IDs as route shields with the link between them drawn as a road.
 * state: "linked" (solid road) | "candidate", "backlink" (dashed) | "missing" (no OSM element) | "broken".
 * The road only repeats the status badge, so it is hidden from screen readers.
 */
function linkPairHtml(qid, osmRef, state) {
  const empty = (text) => `<span class="sign-shield sign-shield--empty" dir="ltr">${text}</span>`;
  const ref = osmRef ? OsmAuth.parseOsmRef(osmRef) : null;
  const shield = (href, text) =>
    `<a class="sign-shield" href="${href}" target="_blank" rel="noopener" dir="ltr">${escapeHtml(text)}</a>`;
  return `
    <div class="link-pair link-pair--${state}">
      ${qid ? shield(`https://www.wikidata.org/wiki/${escapeHtml(qid)}`, qid) : empty("Wikidata")}
      <span class="link-pair-road" aria-hidden="true"></span>
      ${ref ? shield(`https://www.openstreetmap.org/${ref.type}/${ref.id}`, `${ref.type}/${ref.id}`)
            : empty("OSM")}
    </div>`;
}

window.linkPairHtml = linkPairHtml;
window.escapeHtml = escapeHtml;
window.icon = icon;
window.safeUrl = safeUrl;
window.commonsImageUrl = commonsImageUrl;

const MappingTools = {
  JOSM_BASE: "http://127.0.0.1:8111",

  /**
   * JOSM Remote Control: Load bounding box and zoom.
   */
  async josmLoadAndZoom(lat, lon, selectRef = null) {
    const delta = 0.002; // ~220m bounding box
    let url = `${this.JOSM_BASE}/load_and_zoom?left=${lon - delta}&right=${lon + delta}&top=${lat + delta}&bottom=${lat - delta}`;
    const ref = selectRef ? OsmAuth.parseOsmRef(selectRef) : null;
    if (ref && (!lat || !lon)) {
      // Some relations have no known position: load the element itself
      url = `${this.JOSM_BASE}/load_object?objects=${ref.type}${ref.id}`;
    } else if (ref) {
      // e.g. "n12345" -> "node12345", "w987" -> "way987"
      url += `&select=${ref.type}${ref.id}`;
    }
    try {
      return this._josmAccepted(await fetch(url));
    } catch (e) {
      Notify.error(i18n("josmError"));
      return false;
    }
  },

  /** JOSM answers refused or unknown commands with an HTTP error, which fetch() does not throw on. */
  _josmAccepted(res) {
    if (!res.ok) Notify.error(i18n("josmRejected", { status: res.status }));
    return res.ok;
  },

  /**
   * JOSM Remote Control: Load an element and offer the wikidata tag for it.
   */
  async josmAddTags(osmRef, qid) {
    const ref = osmRef ? OsmAuth.parseOsmRef(osmRef) : null;
    if (!ref) {
      Notify.info(i18n("josmNeedsElement"));
      return false;
    }
    const url = `${this.JOSM_BASE}/load_object?objects=${ref.type}${ref.id}&addtags=${encodeURIComponent(`wikidata=${qid}`)}`;
    try {
      return this._josmAccepted(await fetch(url));
    } catch (e) {
      Notify.error(i18n("josmError"));
      return false;
    }
  },

  /**
   * Generates direct link to OSM iD Editor.
   */
  getIdEditorUrl(lat, lon, osmRef = null) {
    const ref = (!lat || !lon) && osmRef ? OsmAuth.parseOsmRef(osmRef) : null;
    if (ref) return `https://www.openstreetmap.org/edit?editor=id&${ref.type}=${ref.id}`;
    return `https://www.openstreetmap.org/edit?editor=id#map=19/${lat}/${lon}`;
  },

  _qsTodayUtc(dateIso = null) {
    return dateIso || new Date().toISOString().slice(0, 10);
  },

  _qsOsmReference(osmType, osmId, sep = "\t", dateIso = null) {
    const url = `https://www.openstreetmap.org/${osmType}/${osmId}`;
    const retrieved = `+${this._qsTodayUtc(dateIso)}T00:00:00Z/11`;
    return ["S248", "Q936", "S854", `"${url}"`, "S813", retrieved].join(sep);
  },

  /**
   * Generates QuickStatements v2 format string with OSM provenance reference.
   */
  getQuickStatements(qid, osmRef, dateIso = null) {
    const ref = osmRef ? OsmAuth.parseOsmRef(osmRef) : null;
    if (!ref) return `${qid}|P11693|""`;
    // Each OSM element type has its own Wikidata property, and the value is the bare numeric ID:
    // P11693 = OpenStreetMap node ID, P10689 = OpenStreetMap way ID, P402 = OpenStreetMap relation ID
    const prop = { node: "P11693", way: "P10689", relation: "P402" }[ref.type];
    return `${qid}\t${prop}\t"${ref.id}"\t${this._qsOsmReference(ref.type, ref.id, "\t", dateIso)}`;
  },

  /**
   * Generates a direct QuickStatements v1 URL with OSM provenance reference.
   */
  getQuickStatementsUrl(qid, prop, osmId, dateIso = null) {
    const type = { P11693: "node", P10689: "way", P402: "relation" }[prop];
    const parts = [qid, prop, `"${osmId}"`];
    if (type) {
      const url = `https://www.openstreetmap.org/${type}/${osmId}`;
      const retrieved = `+${this._qsTodayUtc(dateIso)}T00:00:00Z/11`;
      parts.push("S248", "Q936", "S854", `"${url}"`, "S813", retrieved);
    }
    return `https://quickstatements.toolforge.org/#/v1=${parts.map(p => encodeURIComponent(p)).join("|")}`;
  },

  /**
   * Generates QuickStatements v2 batch lines for high-confidence reverse back-links.
   */
  generateQuickStatementsBatch(reverseItems, dateIso = null) {
    const propToType = { P11693: "node", P10689: "way", P402: "relation" };
    const lines = [];
    for (const it of reverseItems) {
      if (it.kind === "missing_backlink" && it.suggested_fix && it.suggested_fix.target === "wikidata") {
        const qid = it.qid;
        const prop = it.suggested_fix.property;
        const val = it.suggested_fix.value;
        if (qid && prop && val) {
          const osmType = propToType[prop];
          const refPart = osmType ? `\t${this._qsOsmReference(osmType, val, "\t", dateIso)}` : "";
          lines.push(`${qid}\t${prop}\t"${val}"${refPart}`);
        }
      }
    }
    return lines.join("\n");
  },

  /**
   * Generates External Research Search URLs (NSI Style).
   */
  getGoogleSearchUrl(name) {
    return `https://www.google.com/search?q=${encodeURIComponent(name)}`;
  },

  /** English Wikipedia article URL for a title, or "" when there is none. */
  getEnglishWikipediaUrl(title) {
    return title ? `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, "_"))}` : "";
  },

  /** Wikipedia's Content Translation tool, set to translate an English article into Arabic. */
  getArabicTranslationUrl(enTitle, arTitle) {
    const params = new URLSearchParams({ from: "en", to: "ar", page: enTitle });
    if (arTitle) params.set("targettitle", arTitle);
    return `https://ar.wikipedia.org/wiki/Special:ContentTranslation?${params}`;
  },

  getWikipediaSearchUrl(name) {
    return `https://www.google.com/search?q=${encodeURIComponent(name)}+site%3Awikipedia.org`;
  },

  getWikidataSearchUrl(name) {
    return `https://www.wikidata.org/w/index.php?search=${encodeURIComponent(name)}`;
  },

  /**
   * Generates NSI-style interactive Overpass Turbo query with 3-color MapCSS:
   * Red (missing): Features matching name in OSM
   * Orange (candidate): Features matching the category tag in OSM without wikidata link
   * Green (linked): Features correctly linked with wikidata=Q...
   */
  generateOverpassQuery(item, tags) {
    const qid = `Q${item[0]}`;
    const lat = item[1];
    const lon = item[2];
    const name = item[5] || item[6] || "";
    const cleanName = name.replace(/"/g, '\\"');

    // Find main key/val pair from generated tags
    let mainK = "", mainV = "";
    for (let k of ["amenity", "historic", "tourism", "place", "shop", "leisure", "natural", "waterway", "aeroway", "man_made", "boundary"]) {
      if (tags[k]) {
        mainK = k;
        mainV = tags[k];
        break;
      }
    }

    const categoryClause = mainK ? `\n  nwr["${mainK}"="${mainV}"];` : "";
    const categoryStyle = mainK ? `
node["${mainK}"="${mainV}"],
way["${mainK}"="${mainV}"],
relation["${mainK}"="${mainV}"] {
  color: #e07a00;
  fill-color: #e07a00;
  fill-opacity: 0.4;
}` : "";

    const bboxRadius = 0.02; // ~2.2 km around the item
    const south = (lat - bboxRadius).toFixed(4);
    const west = (lon - bboxRadius).toFixed(4);
    const north = (lat + bboxRadius).toFixed(4);
    const east = (lon + bboxRadius).toFixed(4);

    return `[out:json][timeout:60][bbox:${south},${west},${north},${east}];
(
  nwr["name"="${cleanName}"];${categoryClause}
);
out body;
>;
out skel qt;

{{style:
node, way, relation {
  color: #c8102e;
  fill-color: #c8102e;
  fill-opacity: 0.3;
}${categoryStyle}
node["wikidata"="${qid}"],
way["wikidata"="${qid}"],
relation["wikidata"="${qid}"] {
  color: #74452a;
  fill-color: #74452a;
  fill-opacity: 0.6;
}
}}`;
  },

  openOverpassTurbo(item, tags) {
    const query = this.generateOverpassQuery(item, tags);
    const url = `https://overpass-turbo.eu/?Q=${encodeURIComponent(query)}&R`;
    window.open(url, "_blank");
  },

  /**
   * Exports filtered items as official JOSM Tagging Presets XML file.
   * Mappers can add this directly to JOSM Preferences -> Tagging Presets.
   */
  exportJosmPresets(items, countryName) {
    let xml = `<?xml version="1.0" encoding="UTF-8"?>\n`;
    xml += `<presets xmlns="http://josm.openstreetmap.de/tagging-preset-1.0"\n`;
    xml += `         author="OSM x Wikidata GCC Linker"\n`;
    xml += `         shortdescription="GCC Wikidata (${countryName.toUpperCase()})"\n`;
    xml += `         description="Canonical Wikidata Presets for ${countryName.toUpperCase()} features"\n`;
    xml += `         version="1.0">\n`;

    const catMap = {
      1: "Cities and Settlements",
      2: "Heritage and Archaeology",
      3: "Geography and Nature",
      4: "Healthcare and Education",
      5: "Tourism and Commercial",
      6: "Places of Worship"
    };

    const maxPerGroup = 3000;
    let exported = 0;
    const grouped = {};
    for (let it of items) {
      const cat = it[3] || 5;
      if (!grouped[cat]) grouped[cat] = [];
      grouped[cat].push(it);
    }

    const escapeXml = (str) => {
      return String(str || "")
        .replace(/&/g, "&amp;")
        .replace(/'/g, "&apos;")
        .replace(/"/g, "&quot;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
    };

    for (let catId in grouped) {
      const groupName = catMap[catId] || `Category ${catId}`;
      xml += `  <group name="${escapeXml(groupName)}">\n`;

      const groupItems = grouped[catId].slice(0, maxPerGroup);
      exported += groupItems.length;
      for (let it of groupItems) {
        const qid = `Q${it[0]}`;
        const name = it[5] || it[6] || qid;
        const tags = TagGenerator.generateTags(it);

        xml += `    <item name="${escapeXml(name)} (${qid})" type="node,way,relation">\n`;
        for (let [k, v] of Object.entries(tags)) {
          xml += `      <key key="${escapeXml(k)}" value="${escapeXml(v)}"/>\n`;
        }
        xml += `    </item>\n`;
      }
      xml += `  </group>\n`;
    }

    xml += `</presets>\n`;

    this._downloadFile(
      `josm_presets_${countryName.toLowerCase()}.xml`,
      xml,
      "application/xml;charset=utf-8;"
    );
    if (exported < items.length) {
      Notify.info(i18n("josmPresetsTruncated", { exported, total: items.length, max: maxPerGroup }));
    }
  },

  /**
   * Exports filtered items as a MapRoulette Challenge GeoJSON bundle.
   */
  exportMapRoulette(items, countryName) {
    const features = items.map(item => {
      const qid = `Q${item[0]}`;
      const lat = item[1];
      const lon = item[2];
      const statusStr = item[4] === 0 ? "Missing in OSM" : item[4] === 1 ? "Candidate Match" : "Linked";
      return {
        type: "Feature",
        geometry: {
          type: "Point",
          coordinates: [lon, lat]
        },
        properties: {
          qid: qid,
          name_ar: item[5] || "",
          name_en: item[6] || "",
          p31: item[7] || "",
          status: statusStr,
          osm_ref: item[8] || "",
          cand_info: item[9] || "",
          wikipedia_ar: item[11] || "",
          wikipedia_en: this.getEnglishWikipediaUrl(item[15]),
          instruction: `Review and map ${item[5] || item[6] || qid} in OpenStreetMap with tag wikidata=${qid}`
        }
      };
    });

    const geojson = {
      type: "FeatureCollection",
      features: features
    };

    this._downloadFile(
      `maproulette_${countryName.toLowerCase()}_tasks.geojson`,
      JSON.stringify(geojson, null, 2),
      "application/geo+json"
    );
  },

  /**
   * Exports filtered items as CSV.
   */
  exportCsv(items, countryCode) {
    const headers = ["QID", "Latitude", "Longitude", "Category_ID", "Status_Code", "Name_AR", "Name_EN", "P31", "OSM_Ref", "Candidate_Info", "Wikipedia_AR", "Website", "Dissolved", "Wikipedia_EN"];
    const rows = [headers.join(",")];
    // Labels are publicly editable; a leading apostrophe stops spreadsheets running them as formulas.
    const cell = (value) => {
      const s = String(value || "");
      return `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`;
    };

    for (let it of items) {
      const row = [
        `Q${it[0]}`,
        it[1],
        it[2],
        it[3],
        it[4],
        cell(it[5]),
        cell(it[6]),
        it[7] || "",
        it[8] || "",
        cell(it[9]),
        cell(it[11]),
        cell(it[12]),
        it[13] || "",
        `"${this.getEnglishWikipediaUrl(it[15])}"`
      ];
      rows.push(row.join(","));
    }

    this._downloadFile(
      `osm_wikidata_${countryCode.toLowerCase()}.csv`,
      "\uFEFF" + rows.join("\n"), // UTF-8 BOM for Excel
      "text/csv;charset=utf-8;"
    );
  },

  _downloadFile(filename, content, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }
};

window.MappingTools = MappingTools;
