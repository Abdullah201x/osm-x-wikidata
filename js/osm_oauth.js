/**
 * OpenStreetMap OAuth 2.0 (PKCE) Client & OSM Notes API.
 * Adapted from user's GCC20260707 implementation.
 */

const DEFAULT_CLIENT_ID = "66V3GYmV7X9ZP9zIimXwk1Pi-R2YWBLz2peCFLjcImE";

const OsmAuth = {
  CLIENT_ID: localStorage.getItem("osm_oauth_client_id") || DEFAULT_CLIENT_ID,
  // OSM rejects tag values longer than 255 characters
  MAX_TAG_LENGTH: 255,
  // Hard cap per changeset promised in docs/OSM_IMPORT_GUIDELINES.md
  MAX_BATCH_ITEMS: 100,
  ENVIRONMENT: localStorage.getItem("osm_oauth_environment") || "production",
  get NOTE_SIGNATURE() {
    const origin = (typeof window !== "undefined" && window.location.origin) ? window.location.origin : "https://wikidata.saudiosm.org";
    return `via أداة ربط OSM و Wikidata (${origin}) #osm-wikidata-gcc`;
  },

  getUrls() {
    const isDev = this.ENVIRONMENT === "dev";
    const base = isDev ? "https://master.apis.dev.openstreetmap.org" : "https://www.openstreetmap.org";
    const apiBase = isDev ? "https://master.apis.dev.openstreetmap.org" : "https://api.openstreetmap.org";
    return {
      authUrl: `${base}/oauth2/authorize`,
      tokenUrl: `${base}/oauth2/token`,
      userDetailsUrl: `${apiBase}/api/0.6/user/details.json`,
      notesUrl: `${apiBase}/api/0.6/notes.json`,
      apiBase: apiBase
    };
  },

  getRedirectUri() {
    let uri = window.location.origin + window.location.pathname;
    uri = uri.replace(/\/index\.html$/, "");
    if (!uri.endsWith("/")) {
      uri += "/";
    }
    return uri;
  },

  generateRandomString(length = 64) {
    const charset = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
    const randomValues = new Uint8Array(length);
    window.crypto.getRandomValues(randomValues);
    return Array.from(randomValues).map(val => charset[val % charset.length]).join("");
  },

  async generateChallenge(verifier) {
    const encoder = new TextEncoder();
    const data = encoder.encode(verifier);
    const digest = await window.crypto.subtle.digest("SHA-256", data);
    return btoa(String.fromCharCode(...new Uint8Array(digest)))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  },

  async startLogin(clientId = null) {
    this.CLIENT_ID = clientId || DEFAULT_CLIENT_ID;
    localStorage.setItem("osm_oauth_client_id", this.CLIENT_ID);

    const codeVerifier = this.generateRandomString();
    sessionStorage.setItem("osm_oauth_code_verifier", codeVerifier);

    const state = "osm_" + this.generateRandomString(32);
    sessionStorage.setItem("osm_oauth_state", state);
    sessionStorage.setItem("osm_oauth_return_hash", window.location.hash || "");

    const challenge = await this.generateChallenge(codeVerifier);
    const urls = this.getUrls();

    const authUrl = `${urls.authUrl}?response_type=code` +
      `&client_id=${encodeURIComponent(this.CLIENT_ID)}` +
      `&redirect_uri=${encodeURIComponent(this.getRedirectUri())}` +
      `&scope=${encodeURIComponent("read_prefs write_notes write_api")}` +
      `&code_challenge=${challenge}` +
      `&code_challenge_method=S256` +
      `&state=${state}`;

    window.location.href = authUrl;
  },

  async handleCallback() {
    const params = new URLSearchParams(window.location.search);
    const code = params.get("code");
    const state = params.get("state");

    if (!code) return false;

    // Check if callback belongs to Wikidata OAuth instead of OSM
    if (state && !state.startsWith("osm_")) {
      return false;
    }

    const savedState = sessionStorage.getItem("osm_oauth_state");
    const codeVerifier = sessionStorage.getItem("osm_oauth_code_verifier");

    sessionStorage.removeItem("osm_oauth_state");
    sessionStorage.removeItem("osm_oauth_code_verifier");

    // Clean address bar URL while preserving or restoring active hash
    const returnHash = sessionStorage.getItem("osm_oauth_return_hash");
    sessionStorage.removeItem("osm_oauth_return_hash");
    const activeHash = window.location.hash || returnHash || "";
    const cleanUrl = window.location.origin + window.location.pathname + activeHash;
    window.history.replaceState({}, document.title, cleanUrl);

    if (state !== savedState || !codeVerifier) {
      console.warn("OAuth state mismatch or missing verifier.");
      return false;
    }

    try {
      const urls = this.getUrls();
      const body = new URLSearchParams({
        grant_type: "authorization_code",
        code: code,
        redirect_uri: this.getRedirectUri(),
        client_id: this.CLIENT_ID,
        code_verifier: codeVerifier
      });

      const response = await fetch(urls.tokenUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body
      });

      if (!response.ok) throw new Error("Failed to exchange code for token");

      const tokenData = await response.json();
      localStorage.setItem("osm_access_token", tokenData.access_token);
      localStorage.setItem("osm_token_scope", tokenData.scope || "");

      await this.fetchUserDetails();
      return true;
    } catch (e) {
      console.error("OAuth exchange failed:", e);
      return false;
    }
  },

  async fetchUserDetails() {
    const token = localStorage.getItem("osm_access_token");
    if (!token) return null;

    try {
      const urls = this.getUrls();
      const res = await fetch(urls.userDetailsUrl, {
        headers: { "Authorization": `Bearer ${token}` }
      });
      if (res.ok) {
        const data = await res.json();
        const user = data.user;
        localStorage.setItem("osm_user_name", user.display_name);
        return user;
      }
    } catch (e) {
      console.error("Failed to fetch OSM user details:", e);
    }
    return null;
  },

  getUserName() {
    return localStorage.getItem("osm_user_name");
  },

  logout() {
    localStorage.removeItem("osm_access_token");
    localStorage.removeItem("osm_token_scope");
    localStorage.removeItem("osm_user_name");
  },

  isLoggedIn() {
    return !!localStorage.getItem("osm_access_token");
  },

  isAuthenticated() {
    return this.isLoggedIn();
  },

  getChangesetUrl(changesetId) {
    const isDev = this.ENVIRONMENT === "dev";
    const base = isDev ? "https://master.apis.dev.openstreetmap.org" : "https://www.openstreetmap.org";
    return `${base}/changeset/${changesetId}`;
  },

  parseOsmRef(osmRef) {
    if (!osmRef) return null;
    const str = String(osmRef).trim();
    const types = { n: "node", node: "node", w: "way", way: "way", r: "relation", relation: "relation" };
    let m = str.match(/^([a-z]+)\/(\d+)$/i);
    if (m && types[m[1].toLowerCase()]) {
      return { type: types[m[1].toLowerCase()], id: m[2] };
    }
    m = str.match(/^([nwr])(\d+)$/i);
    if (m) {
      return { type: types[m[1].toLowerCase()], id: m[2] };
    }
    if (/^\d+$/.test(str)) {
      return { type: "node", id: str };
    }
    return null;
  },

  _truncateTag(str) {
    const chars = Array.from(String(str || ""));
    return chars.length > this.MAX_TAG_LENGTH
      ? chars.slice(0, this.MAX_TAG_LENGTH - 1).join("") + "…"
      : chars.join("");
  },

  _escapeXml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/'/g, "&apos;")
      .replace(/"/g, "&quot;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  },

  getCountryName(countryCode) {
    const code = (countryCode || "").toLowerCase();
    const map = {
      sa: "Saudi Arabia",
      ae: "United Arab Emirates",
      kw: "Kuwait",
      qa: "Qatar",
      om: "Oman",
      bh: "Bahrain"
    };
    return map[code] || "GCC";
  },

  /**
   * Generates a descriptive, community-compliant changeset comment.
   */
  generateChangesetComment(items, countryCode = "") {
    const list = Array.isArray(items) ? items : [items];
    const country = this.getCountryName(countryCode);
    const count = list.length;

    if (count === 1) {
      const it = list[0];
      const nameAr = it.nameAr || "";
      const nameEn = it.nameEn || "";
      let name = "";
      if (nameAr && nameEn && nameAr !== nameEn) {
        name = `${nameAr} (${nameEn})`;
      } else {
        name = nameAr || nameEn || it.name || it.displayName || it.qid;
      }
      const ref = it.osmRef ? ` on ${it.osmRef}` : "";
      const cleanQid = it.qid.startsWith("Q") ? it.qid : `Q${it.qid}`;
      return `Link "${name}" to Wikidata ${cleanQid}${ref} in ${country} #osm-wikidata-gcc`;
    }

    // Batch comment
    const sampleNames = list
      .slice(0, 3)
      .map(i => i.nameAr || i.nameEn || i.name || i.qid)
      .filter(Boolean);

    if (count <= 3) {
      const namesStr = sampleNames.map(n => `"${n}"`).join(", ");
      return `Link ${count} features (${namesStr}) to Wikidata in ${country} #osm-wikidata-gcc`;
    } else {
      const remaining = count - sampleNames.length;
      return `Link ${count} features (${sampleNames.join(", ")}, +${remaining} more) to Wikidata in ${country} #osm-wikidata-gcc`;
    }
  },

  /**
   * Persistent Changeset History Manager (Stored in LocalStorage)
   */
  getChangesetHistory() {
    try {
      const data = localStorage.getItem("osm_wd_changeset_history");
      return data ? JSON.parse(data) : [];
    } catch (e) {
      console.warn("Error reading changeset history:", e);
      return [];
    }
  },

  saveChangesetRecord(record) {
    try {
      const history = this.getChangesetHistory();
      // Add new record at the top
      history.unshift({
        ...record,
        timestamp: record.timestamp || Date.now()
      });
      // Cap at 300 recent changesets
      if (history.length > 300) {
        history.length = 300;
      }
      localStorage.setItem("osm_wd_changeset_history", JSON.stringify(history));
      // Dispatch custom event for real-time UI synchronization
      window.dispatchEvent(new CustomEvent("osm-history-updated", { detail: record }));
      return true;
    } catch (e) {
      console.error("Failed to save changeset record:", e);
      return false;
    }
  },

  clearChangesetHistory() {
    localStorage.removeItem("osm_wd_changeset_history");
    window.dispatchEvent(new CustomEvent("osm-history-updated", { detail: null }));
  },

  exportHistoryCsv() {
    const history = this.getChangesetHistory();
    if (!history || history.length === 0) {
      Notify.info(i18n("noHistoryToExport"));
      return;
    }

    const rows = [
      ["Changeset ID", "Changeset URL", "Date & Time", "OSM User", "Type", "Country", "Comment", "Item Name", "Wikidata QID", "OSM Ref", "OSM URL", "New Version", "Status"]
    ];

    for (let cs of history) {
      const dateStr = new Date(cs.timestamp).toISOString();
      const typeStr = cs.isBatch ? `Batch (${cs.itemCount})` : "Single";
      for (let item of (cs.items || [])) {
        rows.push([
          cs.changesetId,
          cs.changesetUrl,
          dateStr,
          cs.user || "",
          typeStr,
          cs.country || "",
          cs.comment || "",
          item.name || item.nameAr || item.nameEn || "",
          item.qid || "",
          item.osmRef || "",
          item.osmRef ? `https://www.openstreetmap.org/${this.parseOsmRef(item.osmRef)?.type || 'node'}/${this.parseOsmRef(item.osmRef)?.id || ''}` : "",
          item.version || "",
          item.status || "success"
        ]);
      }
    }

    // Names and comments are free text; a leading quote stops spreadsheets running them as formulas.
    const cell = (c) => `"${String(c).replace(/^[=+\-@\t\r]/, "'$&").replace(/"/g, '""')}"`;
    const csvContent = "\uFEFF" + rows.map(r => r.map(cell).join(",")).join("\n");
    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.setAttribute("download", `osm_wikidata_changeset_history_${new Date().toISOString().slice(0, 10)}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  },

  exportHistoryJson() {
    const history = this.getChangesetHistory();
    const blob = new Blob([JSON.stringify(history, null, 2)], { type: "application/json;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.setAttribute("download", `osm_wikidata_changeset_history_${new Date().toISOString().slice(0, 10)}.json`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  },

  /** Error for an element that already links to another item: never overwrite it silently. */
  _wikidataConflict(ref, existingQid, newQid) {
    const err = new Error(i18n("wikidataTagConflict", { ref: `${ref.type}/${ref.id}`, existing: existingQid, qid: newQid }));
    err.code = "WIKIDATA_CONFLICT";
    err.existingQid = existingQid;
    return err;
  },

  /**
   * Links a Wikidata QID to an existing OSM element directly via OSM API 0.6.
   * Creates an assisted changeset, updates the element with wikidata=Q..., and closes the changeset.
   */
  async linkOsmElement(osmRef, qid, extraTags = {}, customComment = "", featureName = "", countryCode = "") {
    const token = localStorage.getItem("osm_access_token");
    if (!token) {
      throw new Error("NOT_AUTHENTICATED");
    }

    const ref = this.parseOsmRef(osmRef);
    if (!ref) {
      throw new Error(`Invalid OSM Reference: "${osmRef}"`);
    }

    const urls = this.getUrls();
    const cleanQid = qid.startsWith("Q") ? qid : `Q${qid}`;

    // 1. Fetch current element XML
    const elemUrl = `${urls.apiBase}/api/0.6/${ref.type}/${ref.id}`;
    const elemRes = await fetch(elemUrl);
    if (!elemRes.ok) {
      if (elemRes.status === 404 || elemRes.status === 410) {
        throw new Error(`Element ${ref.type}/${ref.id} was not found on OSM or has been deleted.`);
      }
      throw new Error(`Failed to fetch ${ref.type}/${ref.id}: HTTP ${elemRes.status}`);
    }

    const elemXmlText = await elemRes.text();
    const parser = new DOMParser();
    const xmlDoc = parser.parseFromString(elemXmlText, "application/xml");
    const elemNode = xmlDoc.querySelector(`${ref.type}`);
    if (!elemNode) {
      throw new Error(`Failed to parse XML response for ${ref.type}/${ref.id}`);
    }

    // 2. Check existing wikidata tag
    let existingWdTag = elemNode.querySelector('tag[k="wikidata"]');
    if (existingWdTag && existingWdTag.getAttribute("v") === cleanQid) {
      return {
        success: true,
        alreadyLinked: true,
        type: ref.type,
        id: ref.id,
        changesetId: null
      };
    }

    const existingQid = (existingWdTag?.getAttribute("v") || "").trim();
    if (existingQid && existingQid !== cleanQid) {
      throw this._wikidataConflict(ref, existingQid, cleanQid);
    }

    // Add the wikidata tag (or fill in an empty one)
    if (existingWdTag) {
      existingWdTag.setAttribute("v", cleanQid);
    } else {
      const newTag = xmlDoc.createElement("tag");
      newTag.setAttribute("k", "wikidata");
      newTag.setAttribute("v", cleanQid);
      elemNode.appendChild(newTag);
    }

    // Optional: Add wikipedia tag if provided and not already on the object
    if (extraTags && extraTags.wikipedia) {
      let existingWikiTag = elemNode.querySelector('tag[k="wikipedia"]');
      if (!existingWikiTag) {
        const newWiki = xmlDoc.createElement("tag");
        newWiki.setAttribute("k", "wikipedia");
        newWiki.setAttribute("v", extraTags.wikipedia);
        elemNode.appendChild(newWiki);
      }
    }

    // 3. Open a Changeset with Improved Comment & Tags
    const defaultComment = this.generateChangesetComment({
      qid: cleanQid,
      osmRef: `${ref.type}/${ref.id}`,
      name: featureName
    }, countryCode);

    const comment = this._truncateTag((customComment || defaultComment).trim());

    const appOrigin = (typeof window !== "undefined" && window.location.origin) ? window.location.origin : "https://wikidata.saudiosm.org";
    const changesetXml = `<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6" generator="OSM x Wikidata GCC Linker">
  <changeset>
    <tag k="created_by" v="OSM x Wikidata GCC Linker (${appOrigin})"/>
    <tag k="comment" v="${this._escapeXml(comment)}"/>
    <tag k="source" v="Wikidata; OpenStreetMap"/>
    <tag k="wikidata" v="${this._escapeXml(cleanQid)}"/>
    <tag k="conflation" v="assisted_wikidata"/>
    <tag k="hashtags" v="#osm-wikidata-gcc"/>
  </changeset>
</osm>`;

    const csRes = await fetch(`${urls.apiBase}/api/0.6/changeset/create`, {
      method: "PUT",
      headers: {
        "Authorization": `Bearer ${token}`,
        "Content-Type": "application/xml; charset=utf-8"
      },
      body: changesetXml
    });

    if (!csRes.ok) {
      const errText = await csRes.text();
      if (csRes.status === 401 || csRes.status === 403) {
        throw new Error("AUTH_EXPIRED");
      }
      throw new Error(`Failed to open changeset (HTTP ${csRes.status}): ${errText}`);
    }

    const changesetId = (await csRes.text()).trim();

    // 4. Update the element with the changeset ID
    elemNode.setAttribute("changeset", changesetId);

    const serializer = new XMLSerializer();
    const updatedElemXml = `<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6" generator="OSM x Wikidata GCC Linker">
${serializer.serializeToString(elemNode)}
</osm>`;

    let newVersion = null;

    try {
      const updateRes = await fetch(`${urls.apiBase}/api/0.6/${ref.type}/${ref.id}`, {
        method: "PUT",
        headers: {
          "Authorization": `Bearer ${token}`,
          "Content-Type": "application/xml; charset=utf-8"
        },
        body: updatedElemXml
      });

      if (!updateRes.ok) {
        const errText = await updateRes.text();
        throw new Error(`Failed to update ${ref.type}/${ref.id} (HTTP ${updateRes.status}): ${errText}`);
      }

      newVersion = (await updateRes.text()).trim();
    } finally {
      // 5. Always close the changeset cleanly
      try {
        await fetch(`${urls.apiBase}/api/0.6/changeset/${changesetId}/close`, {
          method: "PUT",
          headers: { "Authorization": `Bearer ${token}` }
        });
      } catch (closeErr) {
        console.warn("Failed to close changeset cleanly:", closeErr);
      }
    }

    const changesetUrl = this.getChangesetUrl(changesetId);

    // Save record to persistent history
    this.saveChangesetRecord({
      changesetId: changesetId,
      changesetUrl: changesetUrl,
      timestamp: Date.now(),
      user: this.getUserName() || "OSM User",
      isBatch: false,
      itemCount: 1,
      comment: comment,
      country: countryCode || "gcc",
      items: [
        {
          name: featureName || `${ref.type}/${ref.id}`,
          qid: cleanQid,
          osmRef: `${ref.type}/${ref.id}`,
          version: newVersion,
          status: "success"
        }
      ]
    });

    return {
      success: true,
      changesetId: changesetId,
      version: newVersion,
      type: ref.type,
      id: ref.id,
      url: `https://www.openstreetmap.org/${ref.type}/${ref.id}`,
      changesetUrl: changesetUrl
    };
  },

  /** Ordered [[k, v], ...] of an OSM element node's tags. */
  _elementTags(elemNode) {
    return Array.from(elemNode.querySelectorAll("tag")).map((tag) => [tag.getAttribute("k"), tag.getAttribute("v")]);
  },

  /**
   * Tag-level diff between two [[k, v], ...] lists, in the order keys first appear.
   * @returns {Array<{key: string, before: string|null, after: string|null, op: "add"|"modify"|"delete"|"same"}>}
   */
  diffTags(beforeTags, afterTags) {
    const before = new Map(beforeTags);
    const after = new Map(afterTags);
    const keys = [...new Set([...before.keys(), ...after.keys()])];
    return keys.map((key) => {
      const b = before.has(key) ? before.get(key) : null;
      const a = after.has(key) ? after.get(key) : null;
      let op = "same";
      if (b === null) op = "add";
      else if (a === null) op = "delete";
      else if (a !== b) op = "modify";
      return { key, before: b, after: a, op };
    });
  },

  /**
   * Step 1 of a tag repair: reads the element's LIVE version (one single-element
   * GET) and computes the proposed change without writing anything.
   *
   * @param {string} osmRef - "node/123", "way/456", or "relation/789"
   * @param {string} repairType - "replace" | "migrate" | "remove" | "add"
   * @param {Object} options - { newQid, fromTag, targetKey, tags, source, expectedValue, featureName, countryCode, qid }
   *   tags: for "add"; a key the live element already has keeps its value.
   *   expectedValue: the `fromTag` value the dataset scan saw. When given and the
   *   live value differs, the preview is marked `stale` and must not be applied.
   * @returns {Promise<Object>} preview: { ref, repairType, fromTag, liveValue, version,
   *   diff, changed, stale, defaultComment, ... }
   */
  async previewOsmTagRepair(osmRef, repairType, options = {}) {
    const ref = this.parseOsmRef(osmRef);
    if (!ref) {
      throw new Error(`Invalid OSM Reference: "${osmRef}"`);
    }
    if (!["replace", "migrate", "remove", "add"].includes(repairType)) {
      throw new Error(`Unknown repairType: ${repairType}`);
    }

    const urls = this.getUrls();

    // Fetch the current element XML (single element, user-triggered).
    const elemUrl = `${urls.apiBase}/api/0.6/${ref.type}/${ref.id}`;
    const elemRes = await fetch(elemUrl);
    if (!elemRes.ok) {
      if (elemRes.status === 404 || elemRes.status === 410) {
        throw new Error(`Element ${ref.type}/${ref.id} was not found on OSM or has been deleted.`);
      }
      throw new Error(`Failed to fetch ${ref.type}/${ref.id}: HTTP ${elemRes.status}`);
    }

    const elemXmlText = await elemRes.text();
    const parser = new DOMParser();
    const xmlDoc = parser.parseFromString(elemXmlText, "application/xml");
    const elemNode = xmlDoc.querySelector(`${ref.type}`);
    if (!elemNode) {
      throw new Error(`Failed to parse XML response for ${ref.type}/${ref.id}`);
    }

    const beforeTags = this._elementTags(elemNode);
    const fromTag = options.fromTag || "wikidata";
    let existingFromTag = null;
    for (const tag of elemNode.querySelectorAll("tag")) {
      if (tag.getAttribute("k") === fromTag) {
        existingFromTag = tag;
        break;
      }
    }
    const oldVal = existingFromTag ? existingFromTag.getAttribute("v") : null;
    const normQid = (raw) => {
      const qid = raw ? (String(raw).startsWith("Q") ? String(raw) : `Q${raw}`) : "";
      // An empty or malformed value would be published as a broken tag.
      if (!/^Q[1-9]\d*$/.test(qid)) throw new Error(i18n("tagRepairInvalidQid", { value: qid }));
      return qid;
    };

    let comment = "";
    if (repairType === "replace") {
      const cleanNewQid = normQid(options.newQid || "");
      if (existingFromTag) {
        existingFromTag.setAttribute("v", cleanNewQid);
      } else {
        const newTag = xmlDoc.createElement("tag");
        newTag.setAttribute("k", fromTag);
        newTag.setAttribute("v", cleanNewQid);
        elemNode.appendChild(newTag);
      }
      comment = `Update ${fromTag} tag on ${ref.type}/${ref.id} (${oldVal || ""} -> ${cleanNewQid}) #osm-wikidata-gcc`;
    } else if (repairType === "migrate") {
      const targetKey = options.targetKey || "brand:wikidata";
      const cleanMigrateQid = normQid(options.newQid || oldVal || "");
      if (existingFromTag) {
        elemNode.removeChild(existingFromTag);
      }
      let targetTag = null;
      for (const tag of elemNode.querySelectorAll("tag")) {
        if (tag.getAttribute("k") === targetKey) {
          targetTag = tag;
          break;
        }
      }
      if (targetTag) {
        targetTag.setAttribute("v", cleanMigrateQid);
      } else {
        const newTag = xmlDoc.createElement("tag");
        newTag.setAttribute("k", targetKey);
        newTag.setAttribute("v", cleanMigrateQid);
        elemNode.appendChild(newTag);
      }
      comment = `Migrate ${fromTag} tag to ${targetKey}=${cleanMigrateQid} on ${ref.type}/${ref.id} #osm-wikidata-gcc`;
    } else if (repairType === "add") {
      const present = new Set(beforeTags.map(([k]) => k));
      for (const [k, v] of Object.entries(options.tags || {})) {
        if (/(^|:)wikidata$/.test(k)) normQid(v);
        if (present.has(k)) continue;
        const newTag = xmlDoc.createElement("tag");
        newTag.setAttribute("k", k);
        newTag.setAttribute("v", v);
        elemNode.appendChild(newTag);
      }
      comment = `Add ${fromTag}=${options.tags?.[fromTag]} to ${ref.type}/${ref.id} #osm-wikidata-gcc`;
    } else {
      if (existingFromTag) {
        elemNode.removeChild(existingFromTag);
      }
      comment = `Remove invalid ${fromTag} tag (${oldVal || ""}) from ${ref.type}/${ref.id} #osm-wikidata-gcc`;
    }

    const diff = this.diffTags(beforeTags, this._elementTags(elemNode));
    const hasExpected = options.expectedValue !== undefined && options.expectedValue !== null;
    const stale = hasExpected && String(oldVal ?? "").trim() !== String(options.expectedValue).trim();

    return {
      ref,
      osmRef: `${ref.type}/${ref.id}`,
      repairType,
      fromTag,
      liveValue: oldVal,
      expectedValue: hasExpected ? String(options.expectedValue) : null,
      version: elemNode.getAttribute("version"),
      diff,
      changed: diff.some((row) => row.op !== "same"),
      stale,
      defaultComment: comment,
      options,
      _elemNode: elemNode,
    };
  },

  /**
   * Step 2 of a tag repair: uploads a preview from previewOsmTagRepair() in its
   * own changeset. Refuses stale or no-op previews.
   *
   * @param {Object} preview - from previewOsmTagRepair()
   * @param {Object} [opts] - { comment } the (possibly user-edited) changeset comment
   * @returns {Promise<Object>} Result with changesetId, version, url, changesetUrl
   */
  async applyOsmTagRepair(preview, opts = {}) {
    const token = localStorage.getItem("osm_access_token");
    if (!token) {
      throw new Error("NOT_AUTHENTICATED");
    }
    if (!preview || !preview._elemNode) {
      throw new Error("No repair preview to apply");
    }
    if (preview.stale) {
      throw new Error("STALE_ELEMENT");
    }
    if (!preview.changed) {
      throw new Error("NO_CHANGES");
    }

    const { ref, repairType, options } = preview;
    const elemNode = preview._elemNode;
    const comment = this._truncateTag(String(opts.comment || "").trim() || preview.defaultComment);
    const urls = this.getUrls();

    // Open Changeset
    const appOrigin = (typeof window !== "undefined" && window.location.origin) ? window.location.origin : "https://wikidata.saudiosm.org";
    const changesetXml = `<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6" generator="OSM x Wikidata GCC Linker">
  <changeset>
    <tag k="created_by" v="OSM x Wikidata GCC Linker (${appOrigin})"/>
    <tag k="comment" v="${this._escapeXml(comment)}"/>
    <tag k="source" v="${this._escapeXml(options.source || "Wikidata; OpenStreetMap Quality Assurance")}"/>
    <tag k="hashtags" v="#osm-wikidata-gcc"/>
  </changeset>
</osm>`;

    const csRes = await fetch(`${urls.apiBase}/api/0.6/changeset/create`, {
      method: "PUT",
      headers: {
        "Authorization": `Bearer ${token}`,
        "Content-Type": "application/xml; charset=utf-8"
      },
      body: changesetXml
    });

    if (!csRes.ok) {
      const errText = await csRes.text();
      if (csRes.status === 401 || csRes.status === 403) {
        throw new Error("AUTH_EXPIRED");
      }
      throw new Error(`Failed to open changeset (HTTP ${csRes.status}): ${errText}`);
    }

    const changesetId = (await csRes.text()).trim();

    // Update the element inside the changeset. The element keeps the version we
    // previewed, so if someone edited it since, OSM answers 409 instead of
    // silently overwriting their change.
    elemNode.setAttribute("changeset", changesetId);
    const serializer = new XMLSerializer();
    const updatedElemXml = `<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6" generator="OSM x Wikidata GCC Linker">
${serializer.serializeToString(elemNode)}
</osm>`;

    let newVersion = null;
    try {
      const updateRes = await fetch(`${urls.apiBase}/api/0.6/${ref.type}/${ref.id}`, {
        method: "PUT",
        headers: {
          "Authorization": `Bearer ${token}`,
          "Content-Type": "application/xml; charset=utf-8"
        },
        body: updatedElemXml
      });

      if (!updateRes.ok) {
        const errText = await updateRes.text();
        throw new Error(`Failed to update ${ref.type}/${ref.id}: ${errText}`);
      }

      newVersion = (await updateRes.text()).trim();
    } finally {
      // Close changeset
      try {
        await fetch(`${urls.apiBase}/api/0.6/changeset/${changesetId}/close`, {
          method: "PUT",
          headers: { "Authorization": `Bearer ${token}` }
        });
      } catch (closeErr) {
        console.warn("Could not explicitly close changeset:", closeErr);
      }
    }

    const changesetUrl = this.getChangesetUrl(changesetId);
    const oldVal = preview.liveValue;

    // Save record to persistent history
    this.saveChangesetRecord({
      changesetId: changesetId,
      changesetUrl: changesetUrl,
      timestamp: Date.now(),
      user: this.getUserName() || "OSM User",
      isBatch: false,
      isRepair: true,
      repairType: repairType,
      itemCount: 1,
      comment: comment,
      country: options.countryCode || "gcc",
      items: [
        {
          name: options.featureName || `${ref.type}/${ref.id}`,
          qid: options.newQid || oldVal || "",
          osmRef: `${ref.type}/${ref.id}`,
          version: newVersion,
          status: "success"
        }
      ]
    });

    // Mark resolved optimistically
    if (typeof WikidataEdit !== "undefined" && typeof WikidataEdit.markReverseResolved === "function") {
      const itemQid = options.qid || options.newQid || oldVal || "";
      WikidataEdit.markReverseResolved(`${ref.type}${ref.id}:${itemQid}:repair`, {
        osm_type: ref.type,
        osm_id: ref.id,
        action: `osm_${repairType}`,
        changesetId: changesetId,
        resolved_at: Date.now()
      });
      WikidataEdit.markReverseResolved(`${ref.type}${ref.id}:${itemQid}:broken_osm_tag`, {
        osm_type: ref.type,
        osm_id: ref.id,
        action: `osm_${repairType}`,
        changesetId: changesetId,
        resolved_at: Date.now()
      });
    }

    return {
      success: true,
      changesetId: changesetId,
      version: newVersion,
      type: ref.type,
      id: ref.id,
      url: `https://www.openstreetmap.org/${ref.type}/${ref.id}`,
      changesetUrl: changesetUrl
    };
  },

  /**
   * Preview + apply in one step (no review dialog). The UI uses the two steps
   * separately so the mapper sees the live diff first.
   *
   * @param {string} osmRef - "node/123", "way/456", or "relation/789"
   * @param {string} repairType - "replace" | "migrate" | "remove"
   * @param {Object} options - previewOsmTagRepair() options plus { customComment }
   */
  async repairOsmTag(osmRef, repairType, options = {}) {
    if (!localStorage.getItem("osm_access_token")) {
      throw new Error("NOT_AUTHENTICATED");
    }
    const preview = await this.previewOsmTagRepair(osmRef, repairType, options);
    return this.applyOsmTagRepair(preview, { comment: options.customComment });
  },

  /**
   * Links MULTIPLE items within a SINGLE OSM Changeset.
   * Fully conformant with OSM API 0.6 and community batch guidelines.
   *
   * @param {Array} itemsList - Array of { osmRef, qid, nameAr, nameEn, extraTags, country }
   * @param {string} customComment - User provided or edited changeset comment
   * @param {string} countryCode - Active country code
   * @param {Function} onProgress - Callback for real-time progress ({ current, total, item, message })
   */
  async linkOsmElementsBatch(itemsList, customComment = "", countryCode = "", onProgress = null) {
    const token = localStorage.getItem("osm_access_token");
    if (!token) {
      throw new Error("NOT_AUTHENTICATED");
    }

    if (!itemsList || itemsList.length === 0) {
      throw new Error("No items provided for batch linking.");
    }
    if (itemsList.length > this.MAX_BATCH_ITEMS) {
      throw new Error(i18n("changesetTooLarge", { n: itemsList.length, max: this.MAX_BATCH_ITEMS }));
    }

    const urls = this.getUrls();

    // 1. Generate comprehensive changeset comment
    const defaultComment = this.generateChangesetComment(itemsList, countryCode);
    const comment = this._truncateTag((customComment || defaultComment).trim());

    // Collect unique QIDs for changeset tags (up to 20 for tag length safety)
    let uniqueQids = "";
    for (const q of new Set(itemsList.map(i => (i.qid.startsWith("Q") ? i.qid : `Q${i.qid}`)))) {
      const next = uniqueQids ? `${uniqueQids};${q}` : q;
      if (next.length > this.MAX_TAG_LENGTH) break;
      uniqueQids = next;
    }

    // 2. Open ONE Changeset for all items
    const appOrigin = (typeof window !== "undefined" && window.location.origin) ? window.location.origin : "https://wikidata.saudiosm.org";
    const changesetXml = `<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6" generator="OSM x Wikidata GCC Linker">
  <changeset>
    <tag k="created_by" v="OSM x Wikidata GCC Linker (${appOrigin})"/>
    <tag k="comment" v="${this._escapeXml(comment)}"/>
    <tag k="source" v="Wikidata; OpenStreetMap"/>
    <tag k="wikidata" v="${this._escapeXml(uniqueQids)}"/>
    <tag k="conflation" v="assisted_wikidata"/>
    <tag k="hashtags" v="#osm-wikidata-gcc"/>
  </changeset>
</osm>`;

    if (onProgress) {
      onProgress({ current: 0, total: itemsList.length, status: "opening_changeset", message: i18n("progressOpeningChangeset") });
    }

    const csRes = await fetch(`${urls.apiBase}/api/0.6/changeset/create`, {
      method: "PUT",
      headers: {
        "Authorization": `Bearer ${token}`,
        "Content-Type": "application/xml; charset=utf-8"
      },
      body: changesetXml
    });

    if (!csRes.ok) {
      const errText = await csRes.text();
      if (csRes.status === 401 || csRes.status === 403) {
        throw new Error("AUTH_EXPIRED");
      }
      throw new Error(`Failed to open changeset (HTTP ${csRes.status}): ${errText}`);
    }

    const changesetId = (await csRes.text()).trim();
    const changesetUrl = this.getChangesetUrl(changesetId);

    const results = [];
    const serializer = new XMLSerializer();
    const parser = new DOMParser();

    try {
      // 3. Sequentially update each item in the SAME changeset
      for (let i = 0; i < itemsList.length; i++) {
        const item = itemsList[i];
        const ref = this.parseOsmRef(item.osmRef);
        const cleanQid = item.qid.startsWith("Q") ? item.qid : `Q${item.qid}`;
        const displayName = item.nameAr || item.nameEn || item.name || item.displayName || cleanQid;

        if (onProgress) {
          onProgress({
            current: i + 1,
            total: itemsList.length,
            item: item,
            status: "updating_item",
            message: i18n("progressUpdatingItem", { current: i + 1, total: itemsList.length, name: displayName, ref: item.osmRef })
          });
        }

        if (!ref) {
          results.push({
            item,
            success: false,
            error: `Invalid OSM ref: ${item.osmRef}`
          });
          continue;
        }

        try {
          // Fetch element XML
          const elemUrl = `${urls.apiBase}/api/0.6/${ref.type}/${ref.id}`;
          const elemRes = await fetch(elemUrl);
          if (!elemRes.ok) {
            throw new Error(`HTTP ${elemRes.status}`);
          }

          const elemXmlText = await elemRes.text();
          const xmlDoc = parser.parseFromString(elemXmlText, "application/xml");
          const elemNode = xmlDoc.querySelector(`${ref.type}`);
          if (!elemNode) {
            throw new Error(`Failed to parse XML for ${ref.type}/${ref.id}`);
          }

          // Check if already has matching wikidata
          let existingWdTag = elemNode.querySelector('tag[k="wikidata"]');
          if (existingWdTag && existingWdTag.getAttribute("v") === cleanQid) {
            results.push({
              item,
              success: true,
              alreadyLinked: true,
              version: elemNode.getAttribute("version"),
              osmRef: item.osmRef,
              qid: cleanQid,
              name: displayName
            });
            continue;
          }

          const existingQid = (existingWdTag?.getAttribute("v") || "").trim();
          if (existingQid && existingQid !== cleanQid) {
            throw this._wikidataConflict(ref, existingQid, cleanQid);
          }

          if (existingWdTag) {
            existingWdTag.setAttribute("v", cleanQid);
          } else {
            const newTag = xmlDoc.createElement("tag");
            newTag.setAttribute("k", "wikidata");
            newTag.setAttribute("v", cleanQid);
            elemNode.appendChild(newTag);
          }

          // Add wikipedia tag if provided
          if (item.extraTags && item.extraTags.wikipedia) {
            let existingWikiTag = elemNode.querySelector('tag[k="wikipedia"]');
            if (!existingWikiTag) {
              const newWiki = xmlDoc.createElement("tag");
              newWiki.setAttribute("k", "wikipedia");
              newWiki.setAttribute("v", item.extraTags.wikipedia);
              elemNode.appendChild(newWiki);
            }
          }

          // Set element to this changeset ID
          elemNode.setAttribute("changeset", changesetId);

          const updatedXml = `<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6" generator="OSM x Wikidata GCC Linker">
${serializer.serializeToString(elemNode)}
</osm>`;

          const updateRes = await fetch(`${urls.apiBase}/api/0.6/${ref.type}/${ref.id}`, {
            method: "PUT",
            headers: {
              "Authorization": `Bearer ${token}`,
              "Content-Type": "application/xml; charset=utf-8"
            },
            body: updatedXml
          });

          if (!updateRes.ok) {
            const errText = await updateRes.text();
            throw new Error(`HTTP ${updateRes.status}: ${errText}`);
          }

          const newVersion = (await updateRes.text()).trim();

          // Mark verified locally
          LiveVerifier.markVerifiedLocally(cleanQid, item.osmRef, displayName);

          results.push({
            item,
            success: true,
            version: newVersion,
            osmRef: item.osmRef,
            qid: cleanQid,
            name: displayName
          });

          // Polite pause between requests (120ms)
          if (i < itemsList.length - 1) {
            await new Promise(r => setTimeout(r, 120));
          }
        } catch (itemErr) {
          console.error(`Error updating item ${item.osmRef}:`, itemErr);
          results.push({
            item,
            success: false,
            osmRef: item.osmRef,
            qid: cleanQid,
            name: displayName,
            error: itemErr.message,
            code: itemErr.code || null,
            existingQid: itemErr.existingQid || null
          });
        }
      }
    } finally {
      // 4. Always close the changeset cleanly
      if (onProgress) {
        onProgress({
          current: itemsList.length,
          total: itemsList.length,
          status: "closing_changeset",
          message: i18n("progressClosingChangeset")
        });
      }

      try {
        await fetch(`${urls.apiBase}/api/0.6/changeset/${changesetId}/close`, {
          method: "PUT",
          headers: { "Authorization": `Bearer ${token}` }
        });
      } catch (closeErr) {
        console.warn("Failed to close changeset cleanly:", closeErr);
      }
    }

    const successCount = results.filter(r => r.success).length;
    const failCount = results.filter(r => !r.success).length;

    // 5. Save to Persistent History
    const historyRecord = {
      changesetId: changesetId,
      changesetUrl: changesetUrl,
      timestamp: Date.now(),
      user: this.getUserName() || "OSM User",
      isBatch: true,
      itemCount: itemsList.length,
      successCount: successCount,
      failCount: failCount,
      comment: comment,
      country: countryCode || "gcc",
      items: results.map(r => ({
        name: r.name || r.item?.nameAr || r.item?.nameEn || r.item?.qid,
        qid: r.qid || r.item?.qid,
        osmRef: r.osmRef || r.item?.osmRef,
        version: r.version || null,
        status: r.success ? (r.alreadyLinked ? "already_linked" : "success") : "error",
        error: r.error || null,
        lat: r.item?.lat,
        lon: r.item?.lon
      }))
    };

    this.saveChangesetRecord(historyRecord);

    return {
      success: true,
      changesetId: changesetId,
      changesetUrl: changesetUrl,
      results: results,
      total: itemsList.length,
      successCount: successCount,
      failCount: failCount,
      comment: comment
    };
  },

  /**
   * Submits an OSM Note (either authenticated or anonymously).
   */
  async submitNote(lat, lon, text) {
    const urls = this.getUrls();
    const token = localStorage.getItem("osm_access_token");
    const fullText = `${text.trim()}\n\n${this.NOTE_SIGNATURE}`;

    const headers = {};
    if (token) {
      headers["Authorization"] = `Bearer ${token}`;
    }

    const url = `${urls.notesUrl}?lat=${lat}&lon=${lon}&text=${encodeURIComponent(fullText)}`;
    const res = await fetch(url, { method: "POST", headers });

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    }
    return await res.json();
  }
};

if (typeof window !== "undefined") {
  window.OsmAuth = OsmAuth;
}

