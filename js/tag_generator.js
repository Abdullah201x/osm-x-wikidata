/**
 * Smart P31 -> OSM Tag Preset Generator.
 * Composes standard OSM tag sets from Wikidata claims and coordinates.
 */

const TagGenerator = {
  // P31 Ontology Mapping to OSM tags (Aligned with NSI standards)
  ontology: {
    "Q32815": { "amenity": "place_of_worship", "religion": "muslim" },
    "Q16970": { "amenity": "place_of_worship", "religion": "christian" },
    "Q839954": { "historic": "archaeological_site" },
    "Q1081138": { "historic": "heritage" },
    "Q358": { "historic": "heritage" },
    "Q23413": { "historic": "castle" },
    "Q33506": { "tourism": "museum" },
    "Q4989906": { "historic": "monument" },
    "Q16560": { "historic": "castle", "castle_type": "palace" },
    "Q57821": { "historic": "fort" },
    "Q1785071": { "historic": "fort" },
    "Q179700": { "historic": "memorial", "memorial": "statue" },
    "Q8502": { "natural": "peak" },
    "Q187971": { "waterway": "wadi" },
    "Q355304": { "waterway": "wadi" },
    "Q637600": { "natural": "wetland", "wetland": "saltmarsh" },
    "Q25391": { "natural": "dune" },
    "Q184358": { "natural": "reef" },
    "Q23442": { "place": "island" },
    "Q43483": { "man_made": "water_well" },
    "Q124714": { "natural": "spring" },
    "Q12323": { "waterway": "dam" },
    "Q179049": { "boundary": "protected_area", "protect_class": "1" },
    "Q515": { "place": "city" },
    "Q3957": { "place": "town" },
    "Q532": { "place": "village" },
    "Q486972": { "place": "village" },
    "Q123705": { "place": "neighbourhood" },
    "Q16917": { "amenity": "hospital" },
    "Q1774898": { "amenity": "clinic" },
    "Q13107184": { "amenity": "pharmacy" },
    "Q3918": { "amenity": "university" },
    "Q3914": { "amenity": "school" },
    "Q7075": { "amenity": "library" },
    "Q1248784": { "aeroway": "aerodrome" },
    "Q27686": { "tourism": "hotel" },
    "Q11315": { "shop": "mall" },
    "Q180846": { "shop": "supermarket" },
    "Q205495": { "amenity": "fuel" },
    "Q22687": { "amenity": "bank" },
    "Q11707": { "amenity": "restaurant" },
    "Q30022": { "amenity": "cafe" },
    "Q3917681": { "amenity": "embassy" },
    "Q35054": { "amenity": "post_office" },
    "Q483110": { "leisure": "stadium" },
    "Q22698": { "leisure": "park" }
  },

  /**
   * Turns an Arabic Wikipedia article URL into an OSM `wikipedia=ar:<Title>` value,
   * or falls back to `en:<Title>` when only an English article title is known.
   * wikipedia=* is optional enrichment, so a malformed URL is skipped (and logged)
   * rather than blocking the edit; returns null when there is no fallback either.
   */
  wikipediaTag(wikiUrl, enTitle) {
    const fallback = enTitle ? `en:${enTitle}` : null;
    if (!wikiUrl) return fallback;
    try {
      // URLs encode spaces as "_"; OSM wants the human title with real spaces.
      const article = decodeURIComponent(new URL(wikiUrl).pathname.replace(/^\/wiki\//, ""))
        .replace(/_/g, " ")
        .trim();
      return article ? `ar:${article}` : fallback;
    } catch (err) {
      console.warn("Skipping wikipedia tag; unparseable article URL:", wikiUrl, err);
      return fallback;
    }
  },

  /**
   * Generates a dictionary of OSM tags for a given Wikidata item tuple.
   * item tuple: [0:qid_num, 1:lat, 2:lon, 3:cat, 4:status, 5:name_ar, 6:name_en, 7:p31, 8:osm_ref, 9:cand_info, 10:image, 11:wiki_ar, 12:website, 13:dissolved, 14:social, 15:wiki_en title (added in memory by app.js)]
   */
  generateTags(item) {
    const qid = `Q${item[0]}`;
    const nameAr = item[5] || "";
    const nameEn = item[6] || "";
    const p31 = item[7] || "";
    const wikiAr = item[11] || "";
    const website = item[12] || "";
    const dissolvedYear = item[13] || "";
    const socialPipe = item[14] || "";

    const tags = {};

    // In GCC, default name is Arabic, with explicit multilingual tags
    if (nameAr) {
      tags["name"] = nameAr;
      tags["name:ar"] = nameAr;
    } else if (nameEn) {
      tags["name"] = nameEn;
    }

    if (nameEn && nameEn !== nameAr) {
      tags["name:en"] = nameEn;
    }

    tags["wikidata"] = qid;

    const wikipedia = this.wikipediaTag(wikiAr, item[15]);
    if (wikipedia) tags["wikipedia"] = wikipedia;

    // NSI Attribute: Official website
    if (website) {
      tags["website"] = website;
    }

    // NSI Attribute: Social & Digital Identities (Twitter, Instagram, Facebook)
    if (socialPipe) {
      const parts = socialPipe.split("|");
      if (parts[0]) tags["contact:twitter"] = parts[0];
      if (parts[1]) tags["contact:instagram"] = parts[1];
      if (parts[2]) tags["contact:facebook"] = parts[2];
    }

    // Apply P31 ontology tags
    if (this.ontology[p31]) {
      Object.assign(tags, this.ontology[p31]);
    } else {
      // Heuristic detection based on Arabic & English names
      const lowerAr = (nameAr || "").toLowerCase();
      const lowerEn = (nameEn || "").toLowerCase();

      // 1. Places of Worship / Mosques (High Priority in GCC)
      if (
        item[3] === 6 ||
        p31 === "Q32815" ||
        // Whole words only: "جامعة" (university) contains "جامع"
        /(^|[^\u0600-\u06FF])(ال)?(مسجد|جامع|مصلى)(?![\u0600-\u06FF])/.test(lowerAr) ||
        /\b(mosque|masjid|jami)\b/.test(lowerEn)
      ) {
        tags["amenity"] = "place_of_worship";
        tags["religion"] = "muslim";
      }
      // 2. Commercial Banks / ATMs
      else if (lowerAr.includes("بنك") || lowerAr.includes("مصرف") || /\b(banks?)\b/.test(lowerEn)) {
        tags["amenity"] = "bank";
      }
      // 3. Fuel Stations
      else if (lowerAr.includes("محطة وقود") || lowerAr.includes("محطة بنزين") || /\b(fuel|petrol)\b/.test(lowerEn)) {
        tags["amenity"] = "fuel";
      }
      // 4. Supermarkets / Grocery
      else if (lowerAr.includes("سوبرماركت") || lowerAr.includes("هايبرماركت") || lowerAr.includes("تموينات") || /\b((super|hyper)markets?)\b/.test(lowerEn)) {
        tags["shop"] = "supermarket";
      }
      // 5. Healthcare (Hospitals / Clinics / Pharmacies)
      else if (lowerAr.includes("صيدلية") || /\b(pharmacy|pharmacies)\b/.test(lowerEn)) {
        tags["amenity"] = "pharmacy";
      }
      else if (lowerAr.includes("مستوصف") || lowerAr.includes("عيادة") || /\b((poly)?clinics?)\b/.test(lowerEn)) {
        tags["amenity"] = "clinic";
      }
      else if (lowerAr.includes("مستشفى") || lowerAr.includes("مركز صحي") || /\b(hospitals?)\b/.test(lowerEn)) {
        tags["amenity"] = "hospital";
      }
      // 6. Education
      else if (lowerAr.includes("جامعة") || /\b(university)\b/.test(lowerEn)) {
        tags["amenity"] = "university";
      }
      else if (lowerAr.includes("مدرسة") || lowerAr.includes("ثانوية") || lowerAr.includes("ابتدائية") || /\b(schools?)\b/.test(lowerEn)) {
        tags["amenity"] = "school";
      }
      // 7. Hotels, before heritage and nature: they are often named after forts, wadis and mountains
      else if (lowerAr.includes("فندق") || /\b(hotels?)\b/.test(lowerEn)) {
        tags["tourism"] = "hotel";
      }
      // 8. Heritage & Forts
      else if (lowerAr.includes("قلعة") || lowerAr.includes("حصن") || /\b(forts?|fortress|castles?)\b/.test(lowerEn)) {
        tags["historic"] = "castle";
      }
      else if (lowerAr.includes("أثري") || lowerAr.includes("نقوش") || lowerAr.includes("موقع تاريخي") || /\b(archaeological|historic|historical)\b/.test(lowerEn)) {
        tags["historic"] = "archaeological_site";
      }
      // 9. Nature & Geography
      else if (lowerAr.includes("جبل") || /\b(jabal|mount|mountains?)\b/.test(lowerEn)) {
        tags["natural"] = "peak";
      }
      else if (lowerAr.includes("وادي") || /\b(wadi)\b/.test(lowerEn)) {
        tags["waterway"] = "wadi";
      }
      else if (lowerAr.includes("جزيرة") || /\b(islands?)\b/.test(lowerEn)) {
        tags["place"] = "island";
      }
      else if (lowerAr.includes("بئر") || /\b(wells?)\b/.test(lowerEn)) {
        tags["man_made"] = "water_well";
      }
      // 10. Shopping Malls & Commercial
      else if (lowerAr.includes("مول") || lowerAr.includes("سنتر") || /\b(malls?)\b/.test(lowerEn)) {
        tags["shop"] = "mall";
      }
      // Fallback based on category
      else {
        const cat = item[3];
        if (cat === 1) tags["place"] = "village";
        else if (cat === 2) tags["historic"] = "heritage";
        else if (cat === 3) tags["natural"] = "feature";
        else if (cat === 4) tags["amenity"] = "public_facility";
        else if (cat === 5) tags["tourism"] = "attraction";
        else if (cat === 6) {
          tags["amenity"] = "place_of_worship";
          tags["religion"] = "muslim";
        }
      }
    }

    // NSI Dissolution Handling: If feature is dissolved/demolished, mark end_date
    if (dissolvedYear) {
      tags["end_date"] = dissolvedYear;
      // Move the active tag to a lifecycle prefix to avoid mapping defunct objects as active
      for (const key of ["amenity", "shop", "tourism", "leisure", "aeroway", "man_made", "place"]) {
        if (!tags[key]) continue;
        tags[`${key === "place" ? "abandoned" : "disused"}:${key}`] = tags[key];
        delete tags[key];
      }
      if (!tags["historic"]) {
        tags["historic"] = "ruins";
      }
    }

    return tags;
  },

  /**
   * Formats tags as multiline string for copy-pasting.
   */
  formatAsLines(tags) {
    return Object.entries(tags)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n");
  },

  /**
   * Formats tags as JOSM URL parameter string: key1=val1|key2=val2
   */
  formatForJosmUrl(tags) {
    return Object.entries(tags)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join("%7C"); // URL-encoded pipe '|'
  },

  /**
   * Generates OSM XML for a new node ready to paste into JOSM.
   */
  formatAsOsmXml(item, tags) {
    const lat = item[1];
    const lon = item[2];
    let xml = `<?xml version='1.0' encoding='UTF-8'?>\n<osm version='0.6' generator='OSMxWikidataLinker'>\n`;
    xml += `  <node id='-1' lat='${lat}' lon='${lon}' version='0'>\n`;
    for (let [k, v] of Object.entries(tags)) {
      // Escape XML characters
      const escapedVal = String(v)
        .replace(/&/g, "&amp;")
        .replace(/'/g, "&apos;")
        .replace(/"/g, "&quot;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
      xml += `    <tag k='${k}' v='${escapedVal}' />\n`;
    }
    xml += `  </node>\n</osm>`;
    return xml;
  }
};

window.TagGenerator = TagGenerator;
