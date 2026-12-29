/**
 * Hybrid Live Verification Module.
 * Executes on-demand micro-queries against live OSM servers for a 300m radius
 * to detect if an item was mapped after the local PBF extract was generated,
 * and extracts all candidate OSM objects with distance and coordinates.
 */

const LiveVerifier = {
  OVERPASS_ENDPOINTS: [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://lz4.overpass-api.de/api/interpreter"
  ],

  _cache: null,

  getVerifiedCache() {
    if (this._cache) return this._cache;
    try {
      this._cache = JSON.parse(localStorage.getItem("osm_wd_verified_qids") || "{}");
    } catch (e) {
      this._cache = {};
    }
    return this._cache;
  },

  markVerifiedLocally(qid, osmRef, name) {
    const cache = this.getVerifiedCache();
    cache[qid] = {
      osm_ref: osmRef,
      name: name,
      verified_at: Date.now()
    };
    this._cache = cache;
    try {
      localStorage.setItem("osm_wd_verified_qids", JSON.stringify(cache));
    } catch (e) {
      console.warn("Could not save to localStorage:", e);
    }
  },

  isLocallyVerified(qid) {
    const cache = this.getVerifiedCache();
    return cache[qid] || null;
  },

  /**
   * Distance calculation in meters between two lat/lon points.
   */
  calcDistanceM(lat1, lon1, lat2, lon2) {
    const rad = Math.PI / 180;
    const dy = (lat2 - lat1) * 110574.0;
    const dx = (lon2 - lon1) * 111320.0 * Math.cos(lat1 * rad);
    return Math.round(Math.sqrt(dx * dx + dy * dy));
  },

  /**
   * Queries live Overpass for a 300m radius around (lat, lon)
   * and returns all relevant candidate OSM POIs.
   */
  async verifyItemLive(item) {
    const qid = `Q${item[0]}`;
    const lat = item[1];
    const lon = item[2];
    const targetNameAr = ArabicUtils.normalize(item[5] || "", true);
    const english = value => (value || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const targetNameEn = english(item[6]);

    // Query 300m around coordinates (nodes, ways, relations with center)
    const query = `[out:json][timeout:10];(
      node(around:300,${lat},${lon})[amenity];
      node(around:300,${lat},${lon})[historic];
      node(around:300,${lat},${lon})[tourism];
      node(around:300,${lat},${lon})[shop];
      node(around:300,${lat},${lon})[natural];
      node(around:300,${lat},${lon})[place];
      node(around:300,${lat},${lon})[leisure];
      node(around:300,${lat},${lon})[building];
      node(around:300,${lat},${lon})[name];
      way(around:300,${lat},${lon})[amenity];
      way(around:300,${lat},${lon})[historic];
      way(around:300,${lat},${lon})[tourism];
      way(around:300,${lat},${lon})[natural];
      way(around:300,${lat},${lon})[building][name];
      way(around:300,${lat},${lon})[name];
      relation(around:300,${lat},${lon})[name];
    );out body center;`;

    let data = null;
    let endpointIndex = 0;

    while (endpointIndex < this.OVERPASS_ENDPOINTS.length && !data) {
      try {
        const ep = this.OVERPASS_ENDPOINTS[endpointIndex];
        const res = await fetch(`${ep}?data=${encodeURIComponent(query)}`);
        if (res.ok) {
          const body = await res.json();
          // Overpass reports timeouts as HTTP 200 with a remark and partial or empty elements;
          // reading that as "not mapped" invites duplicates.
          if (Array.isArray(body?.elements) && !/runtime error/i.test(body.remark || "")) data = body;
        }
        if (!data) endpointIndex++;
      } catch (e) {
        endpointIndex++;
      }
    }

    if (!data || !data.elements) {
      throw new Error(i18n("liveServerTimeout"));
    }

    const elements = data.elements;
    let directMatch = null;
    const candidates = [];

    for (let el of elements) {
      const tags = el.tags || {};
      const elType = el.type.charAt(0);
      const elRef = `${elType}${el.id}`;

      // Coordinates resolution (node vs way/rel center)
      const elLat = el.lat ?? el.center?.lat;
      const elLon = el.lon ?? el.center?.lon;
      const located = Number.isFinite(elLat) && Number.isFinite(elLon);
      const distM = located ? this.calcDistanceM(lat, lon, elLat, elLon) : null;
      const name = tags.name || tags["name:ar"] || tags["name:en"] || "";

      // Check 1: Direct wikidata tag match
      if ((tags.wikidata || "").split(";").some(value => value.trim() === qid)) {
        directMatch = {
          ref: elRef,
          name: name || elRef,
          distance_m: distM,
          lat: elLat,
          lon: elLon,
          tags: tags,
          is_direct: true
        };
        break;
      }

      // Never propose replacing another item's link or assume missing coordinates are nearby.
      if (!located || tags.wikidata) continue;
      const evidence = [];
      const compare = (target, values, normalize, language) => {
        if (!target) return;
        const names = values.filter(Boolean).flatMap(value => value.split(";")).map(normalize).filter(Boolean);
        if (names.includes(target)) {
          evidence.push(language + "Exact");
        } else if (names.some(candidate => {
          const [short, long] = candidate.length < target.length ? [candidate, target] : [target, candidate];
          return short.length >= 4 && short.includes(" ") && (" " + long + " ").includes(" " + short + " ");
        })) {
          evidence.push(language + "Partial");
        }
      };
      compare(targetNameAr, [tags["name:ar"], tags.name, tags["alt_name:ar"], tags.alt_name],
        value => ArabicUtils.normalize(value, true), "ar");
      compare(targetNameEn, [tags["name:en"], tags.name, tags["alt_name:en"], tags.alt_name], english, "en");

      const exact = evidence.some(key => key.endsWith("Exact"));
      let score = exact ? 0.72 : evidence.length ? 0.42 : 0;
      if (evidence.length === 2) score += 0.06;
      if (!evidence.length) evidence.push("nearOnly");
      if (distM <= 50) {
        score += 0.1;
        evidence.push("within50");
      } else if (distM <= 120) {
        score += 0.05;
        evidence.push("within120");
      }
      if (item[3] === 6 && (tags.amenity === "place_of_worship" || tags.building === "mosque")) {
        score += 0.12;
        evidence.push("worshipType");
      }

      if (score >= 0.4 || (name && distM <= 80)) {
        candidates.push({
          ref: elRef,
          name: name || `${tags.amenity || tags.historic || tags.tourism || elRef}`,
          distance_m: distM,
          lat: elLat,
          lon: elLon,
          tags: tags,
          score: Math.min(1.0, score),
          evidence
        });
      }
    }

    if (directMatch) {
      this.markVerifiedLocally(qid, directMatch.ref, directMatch.name);
      return {
        status: "linked",
        ref: directMatch.ref,
        name: directMatch.name,
        directMatch: directMatch,
        candidates: [directMatch],
        count_nearby: elements.length
      };
    }

    // Sort candidates by score descending, then distance ascending
    candidates.sort((a, b) => b.score - a.score || a.distance_m - b.distance_m);

    if (candidates.length > 0) {
      return {
        status: "candidate",
        ref: candidates[0].ref,
        name: candidates[0].name,
        candidates: candidates.slice(0, 5), // top 5 candidates
        count_nearby: elements.length
      };
    }

    return {
      status: "missing",
      candidates: [],
      count_nearby: elements.length
    };
  }
};

window.LiveVerifier = LiveVerifier;
