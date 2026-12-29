//! Fast PBF scan for the GCC pipeline. Mirrors `pipeline/pbf_extractor.py::GCCPbfHandler`
//! row-for-row: same filters, same centroid math, same rounding, same `tags_json` format.
//!
//! Python keeps schema creation, clearing, relation-centroid SQL and meta bookkeeping;
//! this binary only scans the PBF and inserts rows into the existing tables.

use ahash::{AHashMap, AHashSet};
use clap::Parser;
use osmpbf::{BlobDecode, BlobReader, Element, ElementReader, RelMemberType};
use rusqlite::{params, Connection};
use std::path::{Path, PathBuf};
use std::time::Instant;

/// Order matters: the first present key becomes `main_key`.
const TARGET_TAG_KEYS: [&str; 26] = [
    "amenity", "historic", "tourism", "place", "building", "leisure", "natural", "waterway",
    "aeroway", "man_made", "office", "shop", "healthcare", "craft", "boundary", "emergency",
    "highway", "railway", "landuse", "route", "public_transport", "power", "water", "bridge",
    "military", "barrier",
];

/// Mirrors `BRAND_KEYS` in pbf_extractor.py.
const BRAND_KEYS: [&str; 7] = ["amenity", "shop", "leisure", "tourism", "office", "healthcare", "craft"];

#[derive(Parser, Debug)]
#[command(name = "pbf_extractor_rs", about = "Fast OSM PBF -> osm_cache.db scanner")]
struct Cli {
    /// Current-snapshot .osm.pbf
    #[arg(long)]
    pbf: PathBuf,
    /// Existing SQLite cache DB (tables must already exist)
    #[arg(long)]
    db: PathBuf,
}

type Tags<'a> = Vec<(&'a str, &'a str)>;

struct Base {
    name: String,
    name_ar: String,
    name_en: String,
    main_k: &'static str,
    main_v: String,
    wikipedia: String,
    website: String,
}

struct Row {
    ty: u8, // b'n' | b'w' | b'r'
    id: i64,
    lat: f64,
    lon: f64,
    base: Base,
    /// The QID of a linked row; None => candidate row
    linked: Option<String>,
    /// Empty for candidates that cannot be a brand's branch
    tags_json: String,
}

struct WayPart {
    row: Row,
    refs: Vec<i64>,
}

#[derive(Default)]
struct Acc {
    rows: Vec<Row>,
    ways: Vec<WayPart>,
    members: Vec<(i64, u8, i64, String)>,
}

impl Acc {
    fn merge(mut self, mut o: Acc) -> Acc {
        if self.rows.len() < o.rows.len() {
            std::mem::swap(&mut self.rows, &mut o.rows);
        }
        self.rows.append(&mut o.rows);
        if self.ways.len() < o.ways.len() {
            std::mem::swap(&mut self.ways, &mut o.ways);
        }
        self.ways.append(&mut o.ways);
        if self.members.len() < o.members.len() {
            std::mem::swap(&mut self.members, &mut o.members);
        }
        self.members.append(&mut o.members);
        self
    }
}

fn get<'a>(tags: &Tags<'a>, key: &str) -> Option<&'a str> {
    tags.iter().find(|(k, _)| *k == key).map(|(_, v)| *v)
}

/// Python `tags.get(a) or tags.get(b) or ...` -> "" when all are missing/empty.
fn first_nonempty(tags: &Tags, keys: &[&str]) -> String {
    for k in keys {
        if let Some(v) = get(tags, k) {
            if !v.is_empty() {
                return v.to_string();
            }
        }
    }
    String::new()
}

fn main_tag(tags: &Tags) -> (&'static str, String) {
    for k in TARGET_TAG_KEYS {
        if let Some(v) = get(tags, k) {
            return (k, v.to_string());
        }
    }
    ("", String::new())
}

/// Mirrors `link_tags` in pbf_extractor.py.
fn link_tags(tags: &Tags) -> (String, String) {
    let mut wikipedia = first_nonempty(tags, &["wikipedia"]);
    for (key, lang) in [("wikipedia:ar", "ar"), ("wikipedia:en", "en")] {
        if wikipedia.is_empty() {
            let title = first_nonempty(tags, &[key]);
            if !title.is_empty() {
                wikipedia = format!("{}:{}", lang, title);
            }
        }
    }
    (wikipedia, first_nonempty(tags, &["website", "contact:website"]))
}

/// Python `json.dumps(dict(tags), ensure_ascii=False)`: ", " / ": " separators, last
/// duplicate value wins but keeps first position.
fn tags_json(tags: &Tags) -> String {
    let mut uniq: Vec<(&str, &str)> = Vec::with_capacity(tags.len());
    for &(k, v) in tags {
        if let Some(slot) = uniq.iter_mut().find(|(uk, _)| *uk == k) {
            slot.1 = v;
        } else {
            uniq.push((k, v));
        }
    }
    let mut out = String::with_capacity(tags.len() * 24);
    out.push('{');
    for (i, (k, v)) in uniq.iter().enumerate() {
        if i > 0 {
            out.push_str(", ");
        }
        json_str(&mut out, k);
        out.push_str(": ");
        json_str(&mut out, v);
    }
    out.push('}');
    out
}

fn json_str(out: &mut String, s: &str) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0c}' => out.push_str("\\f"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
}

/// Python `round(x, 6)`: correctly-rounded decimal of the exact double.
fn r6(x: f64) -> f64 {
    format!("{:.6}", x).parse().unwrap_or(x)
}

fn in_gcc_bbox(lat: f64, lon: f64) -> bool {
    (12.0..=34.0).contains(&lat) && (33.0..=61.0).contains(&lon)
}

/// Builds a node/way row (centroid supplied by the caller) or None if not kept.
fn make_row(ty: u8, id: i64, tags: &Tags, lat: f64, lon: f64) -> Option<Row> {
    let wd = get(tags, "wikidata").map(str::trim).filter(|s| !s.is_empty());
    let name = first_nonempty(tags, &["name", "brand", "operator"]);
    let name_ar = first_nonempty(tags, &["name:ar", "brand:ar"]);
    let name_en = first_nonempty(tags, &["name:en", "brand:en"]);
    let (main_k, main_v) = main_tag(tags);
    let is_cand = !main_k.is_empty() && !(name.is_empty() && name_ar.is_empty() && name_en.is_empty());
    if wd.is_none() && !is_cand {
        return None;
    }
    let linked = wd.map(str::to_string);
    let keep_tags = linked.is_some() || BRAND_KEYS.iter().any(|k| get(tags, k).is_some());
    let tags_json = if keep_tags { tags_json(tags) } else { String::new() };
    let (wikipedia, website) = if linked.is_none() { link_tags(tags) } else { Default::default() };
    Some(Row { ty, id, lat, lon, base: Base { name, name_ar, name_en, main_k, main_v, wikipedia, website }, linked, tags_json })
}

/// Cheap pre-check so untagged / irrelevant ways skip the allocations above.
fn way_may_match(tags: &Tags) -> bool {
    get(tags, "wikidata").is_some() || TARGET_TAG_KEYS.iter().any(|k| get(tags, k).is_some())
}

fn member_type(t: RelMemberType) -> u8 {
    match t {
        RelMemberType::Node => b'n',
        RelMemberType::Way => b'w',
        RelMemberType::Relation => b'r',
    }
}

fn assert_not_history_file(path: &Path) -> Result<(), String> {
    let reader = BlobReader::from_path(path).map_err(|e| format!("open '{}': {}", path.display(), e))?;
    for blob in reader {
        let blob = blob.map_err(|e| format!("read header blob: {}", e))?;
        if let BlobDecode::OsmHeader(h) = blob.decode().map_err(|e| format!("decode header: {}", e))? {
            let hist = h.optional_features().iter().chain(h.required_features().iter())
                .any(|f| f == "HistoricalInformation");
            if hist {
                return Err(format!("{} is a history file; use an .osm.pbf", path.display()));
            }
            return Ok(());
        }
    }
    Ok(())
}

fn pass1(pbf: &Path) -> Result<Acc, String> {
    ElementReader::from_path(pbf)
        .map_err(|e| format!("pass 1 open: {}", e))?
        .par_map_reduce(
            |el| {
                let mut acc = Acc::default();
                match el {
                    Element::Node(n) => {
                        let tags: Tags = n.tags().collect();
                        if tags.is_empty() { return acc; }
                        let (lat, lon) = (n.decimicro_lat() as f64 / 1e7, n.decimicro_lon() as f64 / 1e7);
                        if !in_gcc_bbox(lat, lon) { return acc; }
                        if let Some(r) = make_row(b'n', n.id(), &tags, r6(lat), r6(lon)) { acc.rows.push(r); }
                    }
                    Element::DenseNode(n) => {
                        let tags: Tags = n.tags().collect();
                        if tags.is_empty() { return acc; }
                        let (lat, lon) = (n.decimicro_lat() as f64 / 1e7, n.decimicro_lon() as f64 / 1e7);
                        if !in_gcc_bbox(lat, lon) { return acc; }
                        if let Some(r) = make_row(b'n', n.id(), &tags, r6(lat), r6(lon)) { acc.rows.push(r); }
                    }
                    Element::Way(w) => {
                        let tags: Tags = w.tags().collect();
                        if !way_may_match(&tags) { return acc; }
                        if let Some(row) = make_row(b'w', w.id(), &tags, 0.0, 0.0) {
                            acc.ways.push(WayPart { row, refs: w.refs().collect() });
                        }
                    }
                    Element::Relation(r) => {
                        let tags: Tags = r.tags().collect();
                        let Some(wd) = get(&tags, "wikidata").map(str::trim).filter(|s| !s.is_empty()) else { return acc; };
                        let (main_k, main_v) = main_tag(&tags);
                        acc.rows.push(Row {
                            ty: b'r', id: r.id(), lat: 0.0, lon: 0.0,
                            base: Base {
                                name: get(&tags, "name").unwrap_or("").to_string(),
                                name_ar: get(&tags, "name:ar").unwrap_or("").to_string(),
                                name_en: get(&tags, "name:en").unwrap_or("").to_string(),
                                main_k, main_v,
                                wikipedia: String::new(), website: String::new(),
                            },
                            linked: Some(wd.to_string()),
                            tags_json: tags_json(&tags),
                        });
                        for m in r.members() {
                            let role = m.role().unwrap_or("").to_string();
                            acc.members.push((r.id(), member_type(m.member_type), m.member_id, role));
                        }
                    }
                }
                acc
            },
            Acc::default,
            Acc::merge,
        )
        .map_err(|e| format!("pass 1: {}", e))
}

/// Locations (decimicro lat, lon) of every node a kept way references.
fn pass2(pbf: &Path, needed: &AHashSet<i64>) -> Result<AHashMap<i64, (i32, i32)>, String> {
    ElementReader::from_path(pbf)
        .map_err(|e| format!("pass 2 open: {}", e))?
        .par_map_reduce(
            |el| {
                let mut m: AHashMap<i64, (i32, i32)> = AHashMap::new();
                match el {
                    Element::Node(n) if needed.contains(&n.id()) => {
                        m.insert(n.id(), (n.decimicro_lat(), n.decimicro_lon()));
                    }
                    Element::DenseNode(n) if needed.contains(&n.id()) => {
                        m.insert(n.id(), (n.decimicro_lat(), n.decimicro_lon()));
                    }
                    _ => {}
                }
                m
            },
            AHashMap::new,
            |mut a, mut b| {
                if a.len() < b.len() { std::mem::swap(&mut a, &mut b); }
                a.extend(b);
                a
            },
        )
        .map_err(|e| format!("pass 2: {}", e))
}

fn write_db(db: &Path, rows: &[Row], members: &[(i64, u8, i64, String)]) -> Result<(), String> {
    let mut conn = Connection::open(db).map_err(|e| format!("open db: {}", e))?;
    conn.busy_timeout(std::time::Duration::from_secs(60)).map_err(|e| e.to_string())?;
    let _ = conn.query_row("PRAGMA journal_mode=WAL", [], |_| Ok(()));
    conn.execute_batch("PRAGMA synchronous=NORMAL; PRAGMA cache_size=-262144; PRAGMA temp_store=MEMORY").map_err(|e| e.to_string())?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    {
        let mut ins_l = tx.prepare("INSERT OR REPLACE INTO osm_linked VALUES (?,?,?,?,?,?,?,?,?,?,?)").map_err(|e| e.to_string())?;
        let mut ins_c = tx.prepare("INSERT OR REPLACE INTO osm_candidates VALUES (?,?,?,?,?,?,?,?,?,?,?,?)").map_err(|e| e.to_string())?;
        let mut ins_m = tx.prepare("INSERT OR IGNORE INTO osm_relation_members VALUES (?,?,?,?)").map_err(|e| e.to_string())?;
        for r in rows {
            let ty = (r.ty as char).to_string();
            let b = &r.base;
            match &r.linked {
                Some(qid) => ins_l.execute(params![ty, r.id, r.lat, r.lon, qid, b.name, b.name_ar, b.name_en, b.main_k, b.main_v, r.tags_json]),
                None => ins_c.execute(params![ty, r.id, r.lat, r.lon, b.name, b.name_ar, b.name_en, b.main_k, b.main_v, b.wikipedia, b.website, r.tags_json]),
            }
            .map_err(|e| format!("insert: {}", e))?;
        }
        for (rel, ty, mid, role) in members {
            ins_m.execute(params![rel, (*ty as char).to_string(), mid, role]).map_err(|e| format!("insert member: {}", e))?;
        }
    }
    tx.commit().map_err(|e| e.to_string())
}

fn run(cli: &Cli) -> Result<String, String> {
    let t0 = Instant::now();
    assert_not_history_file(&cli.pbf)?;
    let mut acc = pass1(&cli.pbf)?;
    let t1 = t0.elapsed().as_secs_f64();

    let needed: AHashSet<i64> = acc.ways.iter().flat_map(|w| w.refs.iter().copied()).collect();
    let locs = pass2(&cli.pbf, &needed)?;
    let t2 = t0.elapsed().as_secs_f64();
    drop(needed);

    for mut w in std::mem::take(&mut acc.ways) {
        let (mut sl, mut so, mut n) = (0.0f64, 0.0f64, 0u32);
        for r in &w.refs {
            if let Some(&(la, lo)) = locs.get(r) {
                sl += la as f64 / 1e7;
                so += lo as f64 / 1e7;
                n += 1;
            }
        }
        if n == 0 { continue; }
        let (lat, lon) = (sl / n as f64, so / n as f64);
        if !in_gcc_bbox(lat, lon) { continue; }
        w.row.lat = r6(lat);
        w.row.lon = r6(lon);
        acc.rows.push(w.row);
    }

    // Deterministic order: nodes, ways, relations, each by id (same as PBF order).
    let rank = |t: u8| match t { b'n' => 0, b'w' => 1, _ => 2 };
    acc.rows.sort_unstable_by_key(|r| (rank(r.ty), r.id));
    acc.members.sort_unstable();
    acc.members.dedup();

    let t3 = t0.elapsed().as_secs_f64();
    write_db(&cli.db, &acc.rows, &acc.members)?;
    let t4 = t0.elapsed().as_secs_f64();
    let linked = acc.rows.iter().filter(|r| r.linked.is_some()).count();
    Ok(format!(
        "{{\"linked\": {}, \"candidates\": {}, \"relation_members\": {}, \"pass1_s\": {:.2}, \"pass2_s\": {:.2}, \"centroid_s\": {:.2}, \"write_s\": {:.2}, \"total_s\": {:.2}}}",
        linked, acc.rows.len() - linked, acc.members.len(), t1, t2 - t1, t3 - t2, t4 - t3, t0.elapsed().as_secs_f64()
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tags_json_matches_python_json_dumps() {
        let tags: Tags = vec![("name", "a"), ("x", "q\"\\\n\t\u{1}"), ("name", "dup2")];
        // json.dumps({'name': 'a', 'x': 'q"\\\n\t\x01', 'name': 'dup2'}, ensure_ascii=False)
        assert_eq!(tags_json(&tags), "{\"name\": \"dup2\", \"x\": \"q\\\"\\\\\\n\\t\\u0001\"}");
        assert_eq!(tags_json(&Vec::new()), "{}");
    }

    #[test]
    fn r6_matches_python_round() {
        assert_eq!(r6(24.1234565), 24.123456);
        assert_eq!(r6(46.0000005), 46.0);
        assert_eq!(r6(24.7136), 24.7136);
    }

    #[test]
    fn main_tag_uses_first_target_key_in_order() {
        let tags: Tags = vec![("shop", "mall"), ("amenity", "cafe")];
        assert_eq!(main_tag(&tags), ("amenity", "cafe".to_string()));
        assert_eq!(main_tag(&vec![("name", "x")]), ("", String::new()));
    }

    #[test]
    fn link_tags_prefers_the_plain_keys() {
        let tags: Tags = vec![("wikipedia:en", "B"), ("wikipedia:ar", "A"), ("contact:website", "c"), ("website", "w")];
        assert_eq!(link_tags(&tags), ("ar:A".to_string(), "w".to_string()));
        let plain: Tags = vec![("wikipedia:ar", "A"), ("wikipedia", "en:B")];
        assert_eq!(link_tags(&plain), ("en:B".to_string(), String::new()));
    }

    #[test]
    fn make_row_linked_candidate_or_dropped() {
        let linked: Tags = vec![("wikidata", " Q1 "), ("name", "n")];
        assert_eq!(make_row(b'n', 1, &linked, 24.0, 46.0).unwrap().linked.unwrap(), "Q1");
        let cand: Tags = vec![("amenity", "cafe"), ("name:ar", "ar")];
        let row = make_row(b'n', 2, &cand, 24.0, 46.0).unwrap();
        assert!(row.linked.is_none());
        assert_eq!(row.tags_json, "{\"amenity\": \"cafe\", \"name:ar\": \"ar\"}");
        let road: Tags = vec![("highway", "service"), ("name", "n")];
        assert_eq!(make_row(b'w', 5, &road, 24.0, 46.0).unwrap().tags_json, "");
        let unnamed: Tags = vec![("amenity", "cafe")];
        assert!(make_row(b'n', 3, &unnamed, 24.0, 46.0).is_none());
        let blank_wd: Tags = vec![("wikidata", "  ")];
        assert!(make_row(b'n', 4, &blank_wd, 24.0, 46.0).is_none());
    }
}

fn main() {
    let cli = Cli::parse();
    match run(&cli) {
        Ok(s) => println!("{}", s),
        Err(e) => {
            eprintln!("pbf_extractor_rs: {}", e);
            std::process::exit(1);
        }
    }
}
