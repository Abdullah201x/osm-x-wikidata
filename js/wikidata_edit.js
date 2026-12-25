/**
 * Wikidata Edit & Statement Creator.
 * Handles adding OpenStreetMap external ID statements (P402, P10689, P11693) to Wikidata items
 * via Wikibase Action API & REST API with MediaWiki OAuth 2.0 Bearer tokens,
 * EditGroups batch tracking, and optimistic local state management.
 */

const WikidataEdit = {
  // External ID property mappings
  PROPERTY_MAP: {
    relation: "P402",
    way: "P10689",
    node: "P11693"
  },

  // EditGroups session batch identifier (8 hex characters)
  _currentBatchId: null,

  getBatchId() {
    if (!this._currentBatchId) {
      const arr = new Uint8Array(4);
      window.crypto.getRandomValues(arr);
      this._currentBatchId = Array.from(arr).map(b => b.toString(16).padStart(2, "0")).join("");
    }
    return this._currentBatchId;
  },

  resetBatchId() {
    this._currentBatchId = null;
    return this.getBatchId();
  },

  /**
   * Fetches a CSRF token from MediaWiki API.
   */
  async getCsrfToken(accessToken = null) {
    const token = accessToken || await WikidataAuth.ensureAccessToken();
    if (!token) throw new Error("Not authenticated with Wikidata");

    const endpoints = WikidataAuth.getEndpoints();
    // crossorigin=1 (not origin=*) keeps the Bearer-authenticated session on CORS
    // requests; origin=* would silently make them anonymous.
    const url = `${endpoints.wikidataApi}?action=query&meta=tokens&type=csrf&format=json&crossorigin=1`;

    const res = await fetch(url, {
      method: "GET",
      headers: {
        "Authorization": `Bearer ${token}`,
        "Api-User-Agent": "OSMxWikidataLinker/2.0 (https://wikidata.saudiosm.org)"
      }
    });

    if (!res.ok) {
      throw new Error(`Failed to fetch CSRF token: HTTP ${res.status}`);
    }

    const data = await res.json();
    const csrfToken = data.query?.tokens?.csrftoken;
    if (!csrfToken || csrfToken === "+\\") {
      // "+\\" indicates anonymous user token on MediaWiki when Bearer token is rejected
      throw new Error("Invalid or anonymous CSRF token. Please log into Wikidata again.");
    }

    return csrfToken;
  },

  // Wikimedia asks write clients to back off when replication lag is high.
  // Strict default (also used by the batch queue). Wikidata counts Query Service (WDQS)
  // lag in maxlag, and that regularly sits above 5 s for hours.
  MAXLAG_SECONDS: 5,
  // A single edit a person just clicked is not bulk load. WDQS lag (counted in maxlag) often
  // exceeds 15 s for long stretches, so the limit is generous (Wikidata's own web UI sends none).
  MAXLAG_INTERACTIVE_SECONDS: 300,
  MAX_ATTEMPTS: 4,
  MAX_RETRY_WAIT_SECONDS: 60,

  _sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  },

  /** Seconds to wait before retry: the server's Retry-After if sent, else 5s/10s/20s... */
  _retryDelayMs(res, attempt) {
    const header = parseInt(res.headers?.get?.("Retry-After") ?? "", 10);
    const seconds = Number.isFinite(header) && header > 0 ? header : Math.min(5 * 2 ** attempt, 30);
    return Math.min(seconds, this.MAX_RETRY_WAIT_SECONDS) * 1000;
  },

  /** Error for a write that Wikidata may have saved although we got no usable answer. */
  _unconfirmedWrite(reason) {
    const err = new Error(i18n("wdWriteUnconfirmed", { error: reason }));
    err.unconfirmed = true;
    return err;
  },

  /** Error from an API error body. `notWritten` marks a definite refusal. */
  _apiError(error) {
    const code = error.code || "";
    const reason = error.info || code || "Wikidata API returned error";
    if (code.startsWith("internal_api_error")) return this._unconfirmedWrite(reason);
    const err = new Error(reason);
    err.code = code;
    err.notWritten = true;
    return err;
  },

  /**
   * Action API write that waits and retries on `maxlag` errors, on HTTP 429 and on
   * HTTP 503 with Retry-After. Resolves the parsed JSON body. Any other lost or
   * unreadable answer may hide a saved edit, so it is never retried here.
   */
  async _actionApiRequest(url, init) {
    for (let attempt = 0; ; attempt++) {
      let res;
      let json;
      try {
        res = await fetch(url, init);
        json = res.ok ? await res.json() : null;
      } catch (e) {
        throw this._unconfirmedWrite(e.message);
      }
      const throttled = res.status === 429 || (res.status === 503 && !!res.headers?.get?.("Retry-After"));
      const lagged = json?.error?.code === "maxlag";

      if ((throttled || lagged) && attempt < this.MAX_ATTEMPTS - 1) {
        await this._sleep(this._retryDelayMs(res, attempt));
        continue;
      }
      if (throttled || lagged) {
        // Say which signal fired: "busy" alone can't tell lag from a rate limit or an edge 503.
        const detail = lagged
          ? `maxlag: ${json.error.info || "replication lag"}`
          : `HTTP ${res.status}${res.headers?.get?.("Retry-After") ? `, Retry-After ${res.headers.get("Retry-After")}s` : ""}`;
        const body = lagged ? "" : (await res.text().catch(() => "")).slice(0, 500);
        console.warn(`Wikidata write throttled (${detail})`, body);
        const err = new Error(`Wikidata is busy right now. Please try again in a minute. (${detail})`);
        err.busy = true;
        err.detail = detail;
        throw err;
      }
      if (res.status >= 500) throw this._unconfirmedWrite(`HTTP ${res.status}`);
      if (!res.ok) {
        const err = new Error(`Wikidata API request failed: HTTP ${res.status}`);
        err.notWritten = true;
        throw err;
      }
      return json;
    }
  },

  PREVIEW_URL: "/api/v1/edits/preview",
  PREVIEW_MAX_ATTEMPTS: 3,

  /**
   * Asks the backend to dry-run the edit (zero writes). Retries on 429.
   * Throws if the backend is unreachable: the preview is a safety gate, so
   * we refuse to write blind rather than skip it.
   */
  async previewEdit(qid, osmType, osmId, property) {
    const body = JSON.stringify({ qid, property, osm_type: osmType, osm_id: Number(osmId) });

    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetch(this.PREVIEW_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body
        });
      } catch (e) {
        throw new Error("Could not run the pre-flight check (backend unreachable); nothing was written. Use QuickStatements as a fallback.");
      }

      if (res.status === 429 && attempt < this.PREVIEW_MAX_ATTEMPTS - 1) {
        await this._sleep(this._retryDelayMs(res, attempt));
        continue;
      }
      if (!res.ok) {
        throw new Error(`Pre-flight check failed (HTTP ${res.status}); nothing was written.`);
      }
      return res.json();
    }
  },

  /**
   * Live read right before adding a statement the item is believed to lack.
   * Throws if the item already has one or cannot be read; returns the revision read.
   */
  async _requireNoStatement(qid, property, token, endpoints) {
    const fail = (reason) => new Error(i18n("wdLiveCheckFailed", { qid, error: reason }));
    let data;
    try {
      const res = await fetch(`${endpoints.wikidataApi}?action=wbgetentities&ids=${qid}&props=info%7Cclaims&format=json&crossorigin=1`, {
        headers: {
          "Authorization": `Bearer ${token}`,
          "Api-User-Agent": "OSMxWikidataLinker/2.0 (https://wikidata.saudiosm.org)"
        }
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      data = await res.json();
    } catch (e) {
      throw fail(e.message);
    }
    const entity = data?.entities?.[qid];
    if (data?.error || !entity || "missing" in entity || !entity.claims || !(entity.lastrevid > 0)) {
      throw fail(data?.error?.info || "item not found");
    }
    if (entity.redirects) throw fail(`redirect to ${entity.redirects.to}`);
    if (entity.claims[property]?.length) {
      const err = new Error(i18n("wdStatementExists", { qid, prop: property }));
      err.code = "STATEMENT_EXISTS";
      throw err;
    }
    return entity.lastrevid;
  },

  // The backend only knows production Wikidata, so sandbox (test.wikidata.org)
  // QIDs would all read as missing; sandbox writes skip the preview.
  _previewApplies(endpoints) {
    return endpoints.wikidataBase === "https://www.wikidata.org";
  },

  _todayUtcDate() {
    return new Date().toISOString().slice(0, 10);
  },

  /**
   * Builds Action API `wbsetreference` snaks citing the live OpenStreetMap element
   * (P248 = Q936 OpenStreetMap, P854 = OSM URL, P813 = retrieved date).
   */
  buildOsmReferenceSnaks(osmType, osmId, dateIso = null) {
    const osmUrl = `https://www.openstreetmap.org/${osmType}/${osmId}`;
    const timeStr = `+${dateIso || this._todayUtcDate()}T00:00:00Z`;
    return {
      P248: [{
        snaktype: "value",
        property: "P248",
        datavalue: {
          type: "wikibase-entityid",
          value: { "entity-type": "item", "numeric-id": 936, id: "Q936" }
        }
      }],
      P854: [{
        snaktype: "value",
        property: "P854",
        datavalue: { type: "string", value: osmUrl }
      }],
      P813: [{
        snaktype: "value",
        property: "P813",
        datavalue: {
          type: "time",
          value: {
            time: timeStr,
            timezone: 0,
            before: 0,
            after: 0,
            precision: 11,
            calendarmodel: "http://www.wikidata.org/entity/Q1985727"
          }
        }
      }]
    };
  },

  /**
   * Builds Wikibase REST API v1 `references` array citing the live OpenStreetMap element.
   */
  buildRestOsmReferences(osmType, osmId, dateIso = null) {
    const osmUrl = `https://www.openstreetmap.org/${osmType}/${osmId}`;
    const timeStr = `+${dateIso || this._todayUtcDate()}T00:00:00Z`;
    return [{
      parts: [
        { property: { id: "P248" }, value: { type: "value", content: "Q936" } },
        { property: { id: "P854" }, value: { type: "value", content: osmUrl } },
        {
          property: { id: "P813" },
          value: {
            type: "value",
            content: {
              time: timeStr,
              precision: 11,
              calendarmodel: "http://www.wikidata.org/entity/Q1985727"
            }
          }
        }
      ]
    }];
  },

  /**
   * Attaches an OpenStreetMap provenance reference to an already-created statement.
   * Best-effort: returns true on success, false on error without failing the claim write.
   */
  async _attachOsmReference(statementId, osmType, osmId, token, csrfToken, endpoints, summary, maxlag, baserevid = 0) {
    if (!statementId) return false;
    try {
      const refFields = {
        action: "wbsetreference",
        format: "json",
        statement: statementId,
        snaks: JSON.stringify(this.buildOsmReferenceSnaks(osmType, osmId)),
        summary: summary,
        maxlag: String(maxlag),
        token: csrfToken
      };
      if (baserevid > 0) refFields.baserevid = String(baserevid);

      const refJson = await this._actionApiRequest(`${endpoints.wikidataApi}?crossorigin=1`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${token}`,
          "Api-User-Agent": "OSMxWikidataLinker/2.0 (https://wikidata.saudiosm.org)",
          "Content-Type": "application/x-www-form-urlencoded"
        },
        body: new URLSearchParams(refFields).toString()
      });
      if (refJson.error) {
        console.warn("wbsetreference returned error:", refJson.error);
        return false;
      }
      return true;
    } catch (refErr) {
      console.warn("Could not attach OSM reference to statement:", refErr);
      return false;
    }
  },

  /**
   * Adds an OpenStreetMap backlink statement to a Wikidata item.
   * Uses Action API wbcreateclaim + wbsetreference with fallback to Wikibase REST API v1.
   * 
   * @param {string} qid - Wikidata entity ID (e.g. "Q12345")
   * @param {string} osmType - "node", "way", or "relation"
   * @param {string|number} osmId - OSM identifier
   * @param {string} [batchId] - Optional 8-char EditGroups batch hex
   * @param {Object} [options]
   * @param {number} [options.baserevid] - Revision the edit was prepared against
   * @param {number} [options.maxlag] - Max replication/WDQS lag in seconds to accept (default MAXLAG_SECONDS)
   * @returns {Promise<Object>} Result object
   */
  async addOsmBacklink(qid, osmType, osmId, batchId = null, options = {}) {
    const token = await WikidataAuth.ensureAccessToken();
    if (!token) {
      throw new Error("Not authenticated with Wikidata. Please sign in via the top bar.");
    }

    const cleanQid = qid.toUpperCase().trim();
    const type = osmType.toLowerCase().trim();
    const idStr = String(osmId).trim();
    const property = this.PROPERTY_MAP[type];

    if (!property) {
      throw new Error(`Unsupported OSM type: ${osmType}. Expected node, way, or relation.`);
    }

    const activeBatch = batchId || this.getBatchId();
    const summary = `Link OpenStreetMap ${type} ${idStr} (${property}) via OSMxWikidata GCC Linker ([[:toolforge:editgroups/b/CB/${activeBatch}|details]])`;
    const endpoints = WikidataAuth.getEndpoints();

    // 0. Pre-flight: dry-run on the backend before anything is written.
    let baserevid = options.baserevid;
    let warnings = [];
    let missingConstraints = [];
    let osmCoords = null;
    const alreadyLinked = (preview) => {
      this.markReverseResolved(`${type}${idStr}:${cleanQid}:missing_backlink`, {
        qid: cleanQid,
        osm_type: type,
        osm_id: idStr,
        property: property,
        action: "already_linked",
        resolved_at: Date.now()
      });
      return {
        success: true,
        skipped: true,
        method: "already_linked",
        warnings,
        missingConstraints,
        osmCoords,
        unreferencedStatementId: preview.unreferenced_statement_id || null
      };
    };
    // A write with an unknown outcome is never repeated: only a live re-check showing the
    // statement counts as success, anything else surfaces the error.
    const resolveUnconfirmed = async (err) => {
      if (this._previewApplies(endpoints)) {
        const recheck = await this.previewEdit(cleanQid, type, idStr, property).catch((e) => {
          console.warn("Could not re-check the item after an unconfirmed write:", e);
          return null;
        });
        if (recheck?.valid && recheck.status === "already_linked") return alreadyLinked(recheck);
      }
      throw err;
    };
    if (this._previewApplies(endpoints)) {
      const preview = await this.previewEdit(cleanQid, type, idStr, property);
      warnings = preview.warnings || [];
      missingConstraints = preview.missing_constraints || [];
      osmCoords = preview.osm_coords || null;

      if (!preview.valid) {
        const err = new Error(warnings.join(" ") || `Edit rejected by pre-flight check (${preview.status}).`);
        err.previewStatus = preview.status;
        throw err;
      }
      if (preview.status === "already_linked") {
        return alreadyLinked(preview);
      }
      if (baserevid === undefined && preview.baserevid > 0) baserevid = preview.baserevid;
    }

    const effectiveMaxlag = options.maxlag ?? this.MAXLAG_SECONDS;
    let lastError = null;

    // 1. Try Wikibase Action API: wbcreateclaim + wbsetreference
    try {
      const csrfToken = await this.getCsrfToken(token).catch((e) => {
        e.notWritten = true;
        throw e;
      });
      const fields = {
        action: "wbcreateclaim",
        format: "json",
        entity: cleanQid,
        property: property,
        snaktype: "value",
        value: JSON.stringify(idStr), // Wikibase requires string value JSON-encoded: "\"12345\""
        summary: summary,
        maxlag: String(effectiveMaxlag),
        token: csrfToken
      };
      if (baserevid > 0) fields.baserevid = String(baserevid);

      // crossorigin must be in the URL (it is needed on the CORS preflight), not the body.
      const json = await this._actionApiRequest(`${endpoints.wikidataApi}?crossorigin=1`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${token}`,
          "Api-User-Agent": "OSMxWikidataLinker/2.0 (https://wikidata.saudiosm.org)",
          "Content-Type": "application/x-www-form-urlencoded"
        },
        body: new URLSearchParams(fields).toString()
      });

      if (json?.error) throw this._apiError(json.error);
      if (!json?.claim) throw this._unconfirmedWrite("no statement in the response");
      const referenced = await this._attachOsmReference(
        json.claim.id,
        type,
        idStr,
        token,
        csrfToken,
        endpoints,
        summary,
        effectiveMaxlag,
        json.pageinfo?.lastrevid || 0
      );
      const editRecord = {
        id: json.claim.id,
        qid: cleanQid,
        property: property,
        osmType: type,
        osmId: idStr,
        batchId: activeBatch,
        timestamp: Date.now(),
        user: WikidataAuth.getUser()?.username || "You",
        url: `https://www.wikidata.org/wiki/${cleanQid}`
      };
      this.logHistory(editRecord);
      this.markReverseResolved(`${type}${idStr}:${cleanQid}:missing_backlink`, {
        qid: cleanQid,
        osm_type: type,
        osm_id: idStr,
        property: property,
        action: "wikidata_backlink",
        resolved_at: Date.now()
      });
      return {
        success: true,
        method: "wbcreateclaim",
        data: json,
        warnings,
        referenced,
        missingConstraints,
        osmCoords
      };
    } catch (err) {
      // The server asked us to slow down; a second write path would ignore that.
      if (err.busy) throw err;
      if (!err.notWritten) return resolveUnconfirmed(err);
      // REST sends no base revision, so it would bypass the edit-conflict check.
      if (err.code === "editconflict" || err.code === "ratelimited") throw err;
      console.warn("wbcreateclaim attempt failed, trying REST API v1:", err);
      lastError = err;
    }

    // 2. Fallback to Wikibase REST API v1 (includes reference inline)
    try {
      const restUrl = `${endpoints.wikidataRest}/entities/items/${cleanQid}/statements`;
      const payload = {
        statement: {
          property: { id: property },
          value: {
            type: "value",
            content: idStr
          },
          references: this.buildRestOsmReferences(type, idStr)
        },
        comment: summary
      };

      const restRes = await fetch(restUrl, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${token}`,
          "Api-User-Agent": "OSMxWikidataLinker/2.0 (https://wikidata.saudiosm.org)",
          "Content-Type": "application/json"
        },
        body: JSON.stringify(payload)
      }).catch((e) => { throw this._unconfirmedWrite(e.message); });

      if (restRes.ok) {
        const restJson = await restRes.json().catch(() => ({}));
        const editRecord = {
          id: restJson.id || `${cleanQid}$statement`,
          qid: cleanQid,
          property: property,
          osmType: type,
          osmId: idStr,
          batchId: activeBatch,
          timestamp: Date.now(),
          user: WikidataAuth.getUser()?.username || "You",
          url: `https://www.wikidata.org/wiki/${cleanQid}`
        };
        this.logHistory(editRecord);
        this.markReverseResolved(`${type}${idStr}:${cleanQid}:missing_backlink`, {
          qid: cleanQid,
          osm_type: type,
          osm_id: idStr,
          property: property,
          action: "wikidata_backlink",
          resolved_at: Date.now()
        });
        return {
          success: true,
          method: "rest_v1",
          data: restJson,
          warnings,
          referenced: true,
          missingConstraints,
          osmCoords
        };
      } else {
        if (restRes.status >= 500) throw this._unconfirmedWrite(`HTTP ${restRes.status}`);
        const errText = await restRes.text();
        throw new Error(`REST API failed: HTTP ${restRes.status} ${errText}`);
      }
    } catch (restErr) {
      console.error("Both wbcreateclaim and REST API failed:", restErr);
      if (restErr.unconfirmed) return resolveUnconfirmed(restErr);
      throw lastError || restErr;
    }
  },

  /**
   * Adds a P625 (coordinate location) statement sourced from OpenStreetMap.
   * Intended for human-in-the-loop enrichment when an item is missing P625.
   */
  async addCoordinateStatement(qid, lat, lon, osmType, osmId, batchId = null, options = {}) {
    const token = await WikidataAuth.ensureAccessToken();
    if (!token) {
      throw new Error("Not authenticated with Wikidata. Please sign in via the top bar.");
    }

    const cleanQid = qid.toUpperCase().trim();
    const type = osmType.toLowerCase().trim();
    const idStr = String(osmId).trim();
    const numLat = Number(lat);
    const numLon = Number(lon);
    if (!Number.isFinite(numLat) || !Number.isFinite(numLon) || numLat < -90 || numLat > 90 || numLon < -180 || numLon > 180) {
      throw new Error("Invalid coordinates for P625 statement.");
    }

    const activeBatch = batchId || this.getBatchId();
    const summary = `Add coordinate location (P625) from OpenStreetMap ${type} ${idStr} via OSMxWikidata GCC Linker ([[:toolforge:editgroups/b/CB/${activeBatch}|details]])`;
    const endpoints = WikidataAuth.getEndpoints();
    const effectiveMaxlag = options.maxlag ?? this.MAXLAG_INTERACTIVE_SECONDS;

    const coordValue = {
      latitude: Number(numLat.toFixed(6)),
      longitude: Number(numLon.toFixed(6)),
      precision: 0.0001,
      globe: "http://www.wikidata.org/entity/Q2"
    };

    const csrfToken = await this.getCsrfToken(token);
    const baserevid = await this._requireNoStatement(cleanQid, "P625", token, endpoints);
    const fields = {
      action: "wbcreateclaim",
      format: "json",
      entity: cleanQid,
      baserevid: String(baserevid),
      property: "P625",
      snaktype: "value",
      value: JSON.stringify(coordValue),
      summary: summary,
      maxlag: String(effectiveMaxlag),
      token: csrfToken
    };

    const json = await this._actionApiRequest(`${endpoints.wikidataApi}?crossorigin=1`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${token}`,
        "Api-User-Agent": "OSMxWikidataLinker/2.0 (https://wikidata.saudiosm.org)",
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: new URLSearchParams(fields).toString()
    });

    if (json?.error) throw this._apiError(json.error);
    if (!json?.claim) throw this._unconfirmedWrite("no statement in the response");

    const referenced = await this._attachOsmReference(
      json.claim?.id,
      type,
      idStr,
      token,
      csrfToken,
      endpoints,
      summary,
      effectiveMaxlag,
      json.pageinfo?.lastrevid || 0
    );

    this.logHistory({
      id: json.claim?.id || `${cleanQid}$P625`,
      qid: cleanQid,
      property: "P625",
      osmType: type,
      osmId: idStr,
      batchId: activeBatch,
      timestamp: Date.now(),
      user: WikidataAuth.getUser()?.username || "You",
      url: `https://www.wikidata.org/wiki/${cleanQid}`
    });

    return { success: true, method: "wbcreateclaim", data: json, referenced };
  },

  /**
   * Backfills an OpenStreetMap provenance reference (P248=Q936, P854, P813)
   * onto an already-existing unreferenced Wikidata statement.
   */
  async attachReferenceToStatement(qid, statementId, osmType, osmId, batchId = null, options = {}) {
    const token = await WikidataAuth.ensureAccessToken();
    if (!token) {
      throw new Error("Not authenticated with Wikidata. Please sign in via the top bar.");
    }
    if (!statementId) {
      throw new Error("Missing Wikidata statement ID.");
    }

    const cleanQid = qid.toUpperCase().trim();
    const type = osmType.toLowerCase().trim();
    const idStr = String(osmId).trim();
    const activeBatch = batchId || this.getBatchId();
    const summary = `Add OpenStreetMap ${type} ${idStr} reference via OSMxWikidata GCC Linker ([[:toolforge:editgroups/b/CB/${activeBatch}|details]])`;
    const endpoints = WikidataAuth.getEndpoints();
    const effectiveMaxlag = options.maxlag ?? this.MAXLAG_INTERACTIVE_SECONDS;
    const csrfToken = await this.getCsrfToken(token);

    const ok = await this._attachOsmReference(
      statementId,
      type,
      idStr,
      token,
      csrfToken,
      endpoints,
      summary,
      effectiveMaxlag,
      options.baserevid || 0
    );
    if (!ok) {
      throw new Error("Could not attach OpenStreetMap reference to the existing statement.");
    }

    this.logHistory({
      id: `${statementId}#ref`,
      qid: cleanQid,
      property: "ref",
      osmType: type,
      osmId: idStr,
      batchId: activeBatch,
      timestamp: Date.now(),
      user: WikidataAuth.getUser()?.username || "You",
      url: `https://www.wikidata.org/wiki/${cleanQid}`
    });
    return { success: true, statementId };
  },

  /**
   * Adds a P131 (located in the administrative territorial entity) statement
   * after human confirmation from the guided P131 picker.
   */
  async addAdminEntityStatement(qid, p131Qid, osmType, osmId, batchId = null, options = {}) {
    const token = await WikidataAuth.ensureAccessToken();
    if (!token) {
      throw new Error("Not authenticated with Wikidata. Please sign in via the top bar.");
    }

    const cleanQid = qid.toUpperCase().trim();
    const cleanP131 = String(p131Qid || "").toUpperCase().trim();
    if (!/^Q[1-9][0-9]*$/.test(cleanP131)) {
      throw new Error("Invalid administrative territorial entity QID.");
    }

    const type = osmType.toLowerCase().trim();
    const idStr = String(osmId).trim();
    const numericId = parseInt(cleanP131.slice(1), 10);
    const activeBatch = batchId || this.getBatchId();
    const summary = `Add administrative territorial entity (P131=${cleanP131}) via OSMxWikidata GCC Linker ([[:toolforge:editgroups/b/CB/${activeBatch}|details]])`;
    const endpoints = WikidataAuth.getEndpoints();
    const effectiveMaxlag = options.maxlag ?? this.MAXLAG_INTERACTIVE_SECONDS;
    const csrfToken = await this.getCsrfToken(token);
    const baserevid = await this._requireNoStatement(cleanQid, "P131", token, endpoints);

    const fields = {
      action: "wbcreateclaim",
      format: "json",
      entity: cleanQid,
      baserevid: String(baserevid),
      property: "P131",
      snaktype: "value",
      value: JSON.stringify({ "entity-type": "item", "numeric-id": numericId, id: cleanP131 }),
      summary: summary,
      maxlag: String(effectiveMaxlag),
      token: csrfToken
    };

    const json = await this._actionApiRequest(`${endpoints.wikidataApi}?crossorigin=1`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${token}`,
        "Api-User-Agent": "OSMxWikidataLinker/2.0 (https://wikidata.saudiosm.org)",
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: new URLSearchParams(fields).toString()
    });

    if (json?.error) throw this._apiError(json.error);
    if (!json?.claim) throw this._unconfirmedWrite("no statement in the response");

    const referenced = await this._attachOsmReference(
      json.claim?.id,
      type,
      idStr,
      token,
      csrfToken,
      endpoints,
      summary,
      effectiveMaxlag,
      json.pageinfo?.lastrevid || 0
    );

    this.logHistory({
      id: json.claim?.id || `${cleanQid}$P131`,
      qid: cleanQid,
      property: "P131",
      osmType: type,
      osmId: idStr,
      batchId: activeBatch,
      timestamp: Date.now(),
      user: WikidataAuth.getUser()?.username || "You",
      url: `https://www.wikidata.org/wiki/${cleanQid}`
    });

    return { success: true, method: "wbcreateclaim", data: json, referenced, p131Qid: cleanP131 };
  },

  /**
   * Searches Wikidata items for the guided P131 (administrative territorial entity) picker.
   */
  async searchAdminEntities(query, lang = "en") {
    const q = String(query || "").trim();
    if (!q) return [];
    const safeLang = lang === "ar" ? "ar" : "en";
    const url = `https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(q)}&language=${safeLang}&uselang=${safeLang}&type=item&limit=6&format=json&origin=*`;
    const res = await fetch(url, {
      headers: { "Api-User-Agent": "OSMxWikidataLinker/2.0 (https://wikidata.saudiosm.org)" }
    });
    if (!res.ok) throw new Error(`Wikidata search failed (HTTP ${res.status})`);
    const data = await res.json();
    return (data.search || []).map(it => ({
      id: it.id,
      label: it.label || it.id,
      description: it.description || ""
    }));
  },

  /**
   * Executes a sequential batch of backlink edits up to max 25 items.
   * Enforces 600ms polite delay between requests.
   * 
   * @param {Array} items - Array of items to process
   * @param {Function} [onProgress] - Callback (current, total, successCount, errorCount, isCancelled)
   * @returns {Promise<Object>} Batch summary
   */
  async addBatchOsmBacklinks(items, onProgress = null) {
    if (!items || items.length === 0) {
      return { total: 0, successful: 0, failed: 0, batchId: null };
    }

    const batch = items.slice(0, 25); // Hard cap 25 items per batch
    const batchId = this.resetBatchId();
    let successful = 0;
    let failed = 0;
    let cancelled = false;

    for (let i = 0; i < batch.length; i++) {
      if (WikidataEdit._cancelBatchRequested) {
        cancelled = true;
        WikidataEdit._cancelBatchRequested = false;
        break;
      }

      const it = batch[i];
      const qid = it.qid || it.wikidata_qid;
      const type = it.osm_type;
      const id = it.osm_id;

      try {
        await this.addOsmBacklink(qid, type, id, batchId);
        successful++;
      } catch (e) {
        console.error(`Batch item failed (${qid}):`, e);
        failed++;
      }

      if (onProgress) {
        onProgress(i + 1, batch.length, successful, failed, cancelled);
      }

      // Polite 600ms delay between edits
      if (i < batch.length - 1) {
        await new Promise(r => setTimeout(r, 600));
      }
    }

    return {
      total: batch.length,
      successful,
      failed,
      cancelled,
      batchId
    };
  },

  cancelBatch() {
    this._cancelBatchRequested = true;
  },

  // -------------------------------------------------------------
  // Optimistic State Management (cross-reload persistence)
  // -------------------------------------------------------------

  getResolvedMap() {
    try {
      const raw = localStorage.getItem("osm_wd_resolved_reverse");
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  },

  isReverseResolved(itemKey) {
    const map = this.getResolvedMap();
    return !!map[itemKey];
  },

  markReverseResolved(itemKey, details) {
    const map = this.getResolvedMap();
    map[itemKey] = {
      ...details,
      resolved_at: Date.now()
    };
    try {
      localStorage.setItem("osm_wd_resolved_reverse", JSON.stringify(map));
    } catch (e) {
      console.warn("Could not save to localStorage:", e);
    }
  },

  unmarkReverseResolved(itemKey) {
    const map = this.getResolvedMap();
    if (map[itemKey]) {
      delete map[itemKey];
      localStorage.setItem("osm_wd_resolved_reverse", JSON.stringify(map));
    }
  },

  pruneOldResolved(pipelineUpdatedAt) {
    if (!pipelineUpdatedAt) return;
    const pipelineTime = new Date(pipelineUpdatedAt).getTime();
    if (isNaN(pipelineTime)) return;

    const map = this.getResolvedMap();
    let changed = false;
    for (const key of Object.keys(map)) {
      if (map[key].resolved_at && map[key].resolved_at < pipelineTime) {
        delete map[key];
        changed = true;
      }
    }
    if (changed) {
      localStorage.setItem("osm_wd_resolved_reverse", JSON.stringify(map));
    }
  },

  // -------------------------------------------------------------
  // Edit History Logging
  // -------------------------------------------------------------

  getEditHistory() {
    try {
      const raw = localStorage.getItem("osm_wd_wikidata_edit_history");
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  },

  logHistory(record) {
    const history = this.getEditHistory();
    history.unshift(record);
    // Cap at 300 entries
    const capped = history.slice(0, 300);
    try {
      localStorage.setItem("osm_wd_wikidata_edit_history", JSON.stringify(capped));
    } catch (e) {
      console.warn("Could not persist Wikidata edit history:", e);
    }
  }
};

window.WikidataEdit = WikidataEdit;
