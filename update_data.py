"""
Master Data Pipeline Runner for OSM x Wikidata GCC Linker.
Orchestrates:
1. PBF scanning via pyosmium (extracting linked entities & candidate POIs).
2. Wikidata SPARQL syncing for GCC countries (with SQLite caching).
3. Spatial join & Arabic name matching.
4. Exporting compact, minified web JSON datasets to data/*.json and data/summary.json.

Compatible with C:\\OSM\\update osm\\update_projects.py.
"""

import os
import sys
import time
import json
import argparse
from collections import defaultdict
from contextlib import contextmanager

# Ensure UTF-8 output on Windows consoles
try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, BASE_DIR)

# Wall-clock seconds per pipeline stage, summed across countries.
STAGE_TIMINGS = defaultdict(float)


@contextmanager
def stage(name):
    """Accumulate elapsed seconds for a named stage into STAGE_TIMINGS."""
    t0 = time.perf_counter()
    try:
        yield
    finally:
        STAGE_TIMINGS[name] += time.perf_counter() - t0

from pipeline.config import GCC_COUNTRIES, DATA_DIR, find_pbf
from pipeline.country_boundaries import extract_and_cache_gcc_boundaries
from pipeline.pbf_extractor import extract_pbf_to_cache
from pipeline.wikidata_fetcher import fetch_country_wikidata, fetch_items_without_coords
from pipeline.matcher import match_country_items
from pipeline.reverse_matcher import run_reverse_analysis
from pipeline.linkable import write_linkable
from pipeline.rejections import fetch_rejections
from pipeline.progress import append_progress
from pipeline.jsonio import write_dataset

def main():
    parser = argparse.ArgumentParser(description="Update OSM x Wikidata GCC datasets.")
    parser.add_argument(
        "--country",
        type=str,
        default="all",
        help="Target country code (sa, ae, kw, qa, bh, om) or 'all' (default).",
    )
    parser.add_argument(
        "--pbf",
        type=str,
        default=None,
        help="Path to .osm.pbf file (auto-detected if omitted).",
    )
    parser.add_argument(
        "--reparse-pbf",
        action="store_true",
        help="Force re-parsing of PBF file even if cached mtime matches.",
    )
    parser.add_argument(
        "--refresh-wikidata",
        action="store_true",
        help="Force fresh Wikidata SPARQL queries instead of using SQLite cache.",
    )
    parser.add_argument(
        "--skip-reverse",
        action="store_true",
        help="Skip reverse analysis QA generation.",
    )
    parser.add_argument(
        "--derive-linkable",
        action="store_true",
        help="Only regenerate data/<cc>_linkable.json from the existing data/<cc>.json (no PBF or network needed).",
    )
    args = parser.parse_args()

    if args.derive_linkable:
        codes = list(GCC_COUNTRIES.keys()) if args.country.lower() == "all" else [args.country.upper()]
        for c_code in codes:
            if c_code not in GCC_COUNTRIES:
                sys.exit(f"[ERROR] Unknown country '{c_code}'. Valid codes: {', '.join(GCC_COUNTRIES.keys())}")
            out = write_linkable(DATA_DIR, c_code)
            print(f"  [Linkable] Wrote {out} ({os.path.getsize(out) / 1024:.1f} KB)")
        return

    print("==================================================")
    print(" OSM x WIKIDATA GCC LINKER - DATA PIPELINE")
    print("==================================================")
    start_time = time.time()

    pbf_file = args.pbf or os.environ.get("OSM_PBF") or find_pbf(BASE_DIR)
    if not pbf_file or not os.path.exists(pbf_file):
        print(f"[ERROR] No .osm.pbf file found. Looked in 'update osm' and '{BASE_DIR}'.")
        sys.exit(1)

    # Propagate explicit --pbf path to downstream helpers (e.g. ReverseAnalyzer -> CountryMatcher)
    os.environ["OSM_PBF"] = pbf_file

    print(f" PBF File:       {os.path.basename(pbf_file)}")
    print(f" PBF Path:       {pbf_file}")
    print(f" Target Country: {args.country.upper()}")
    print("==================================================")

    # Step 1: Scan / Update local PBF cache
    print("\n[Step 1/3] Checking & scanning local PBF file...")
    STAGE_TIMINGS.clear()
    with stage("pbf_extract"):
        linked_cnt, cand_cnt = extract_pbf_to_cache(pbf_file, force_reparse=args.reparse_pbf)
    if not args.skip_reverse:
        with stage("boundaries"):
            extract_and_cache_gcc_boundaries(pbf_file)

    # Determine countries to process
    if args.country.lower() == "all":
        target_countries = list(GCC_COUNTRIES.keys())
    else:
        c_code = args.country.upper()
        if c_code not in GCC_COUNTRIES:
            sys.exit(f"[ERROR] Unknown country '{c_code}'. Valid codes: {', '.join(GCC_COUNTRIES.keys())}")
        target_countries = [c_code]

    # Load existing summary.json if available
    summary_file = os.path.join(DATA_DIR, "summary.json")
    if os.path.exists(summary_file):
        try:
            with open(summary_file, "r", encoding="utf-8") as f:
                summary = json.load(f)
        except Exception:
            summary = {"countries": {}}
    else:
        summary = {"countries": {}}

    summary["updated_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    summary["pbf_file"] = os.path.basename(pbf_file)
    if "countries" not in summary:
        summary["countries"] = {}

    rejections = fetch_rejections()

    # Step 2 & 3: Process countries
    for idx, c_code in enumerate(target_countries, 1):
        c_info = GCC_COUNTRIES[c_code]
        print(f"\n[Step 2/3] ({idx}/{len(target_countries)}) Processing {c_info['name_en']} ({c_code})...")

        # Fetch Wikidata items
        with stage("wikidata_sparql"):
            wd_items = fetch_country_wikidata(c_code, force_refresh=args.refresh_wikidata)
            without_coords = fetch_items_without_coords(c_code, force_refresh=args.refresh_wikidata)

        # Match against OSM
        print(f"  [Matching] Running spatial join & Arabic fuzzy matching for {c_code}...")
        with stage("matching"):
            matched_result = match_country_items(c_code, wd_items, without_coords, rejections)

        # Save country JSON file atomically
        out_file = os.path.join(DATA_DIR, f"{c_code.lower()}.json")
        with stage("export"):
            write_dataset(out_file, matched_result)

        file_size_kb = os.path.getsize(out_file) / 1024
        print(f"  [Export] Wrote {out_file} ({file_size_kb:.1f} KB, {matched_result['counts']['total']:,} items)")

        # Public, import-free copy (status 1 and 2 only) for users not approved to import
        linkable_file = write_linkable(DATA_DIR, c_code, matched_result)
        print(f"  [Export] Wrote {linkable_file} ({os.path.getsize(linkable_file) / 1024:.1f} KB)")

        # Run reverse QA audit for this country
        reverse_counts = None
        if not args.skip_reverse:
            print(f"  [Reverse QA] Running reverse tag audit & back-link analysis for {c_code}...")
            with stage("reverse_qa"):
                reverse_res = run_reverse_analysis(
                    c_code, force_refresh_wikidata=args.refresh_wikidata, rejections=rejections,
                    suggested_refs={it[8] for it in matched_result["items"] if it[4] == 1})
            reverse_counts = reverse_res["counts"]

        else:
            # Not measured this run: keep the last counts, or progress.json would record them as zero
            reverse_counts = summary["countries"].get(c_code, {}).get("reverse_counts")

        # Update summary for this country
        summary["countries"][c_code] = {
            "name_en": c_info["name_en"],
            "name_ar": c_info["name_ar"],
            "file": f"{c_code.lower()}.json",
            "counts": matched_result["counts"]
        }
        if reverse_counts:
            summary["countries"][c_code]["reverse_counts"] = reverse_counts

    # Recompute overall totals from all countries in summary
    summary["total_items"] = sum(c["counts"]["total"] for c in summary["countries"].values())
    summary["total_missing"] = sum(c["counts"]["missing"] for c in summary["countries"].values())
    summary["total_candidates"] = sum(c["counts"]["candidates"] for c in summary["countries"].values())
    summary["total_linked"] = sum(c["counts"]["linked"] for c in summary["countries"].values())
    summary["total_filtered_non_physical"] = sum(c["counts"].get("filtered_non_physical", 0) for c in summary["countries"].values())

    # Recompute overall reverse totals if present
    rev_counts_list = [c["reverse_counts"] for c in summary["countries"].values() if "reverse_counts" in c]
    if rev_counts_list:
        summary["reverse_totals"] = {
            "total_tagged": sum(rc.get("total_tagged", 0) for rc in rev_counts_list),
            "missing_backlink": sum(rc.get("missing_backlink", 0) for rc in rev_counts_list),
            "missing_backlink_high": sum(rc.get("missing_backlink_high", 0) for rc in rev_counts_list),
            "missing_backlink_medium": sum(rc.get("missing_backlink_medium", 0) for rc in rev_counts_list),
            "missing_backlink_low": sum(rc.get("missing_backlink_low", 0) for rc in rev_counts_list),
            "broken_osm_tag": sum(rc.get("broken_osm_tag", 0) for rc in rev_counts_list),
            "conflict": sum(rc.get("conflict", 0) for rc in rev_counts_list),
            "review_gap": sum(rc.get("review_gap", 0) for rc in rev_counts_list),
            "missing_tags": sum(rc.get("missing_tags", 0) for rc in rev_counts_list),
            "no_item": sum(rc.get("no_item", 0) for rc in rev_counts_list),
            "brand_tags": sum(rc.get("brand_tags", 0) for rc in rev_counts_list),
            "place_issue": sum(rc.get("place_issue", 0) for rc in rev_counts_list),
        }

    summary["timings_s"] = {k: round(v, 1) for k, v in STAGE_TIMINGS.items()}

    # Write summary.json atomically
    summary_file = os.path.join(DATA_DIR, "summary.json")
    tmp_summary = summary_file + ".tmp"
    with open(tmp_summary, "w", encoding="utf-8") as f:
        json.dump(summary, f, ensure_ascii=False, indent=2)
    os.replace(tmp_summary, summary_file)

    # One row per country for the progress-over-time sparklines
    progress_file = append_progress(DATA_DIR, summary)

    elapsed = time.time() - start_time
    print("\n==================================================")
    print(" PIPELINE RUN COMPLETE")
    print(f" Elapsed Time:     {elapsed:.1f}s")
    for name, secs in STAGE_TIMINGS.items():
        print(f"   {name:<16}{secs:8.1f}s  ({100 * secs / elapsed:4.1f}%)" if elapsed else f"   {name}: {secs:.1f}s")
    print(f" Total GCC Items:  {summary['total_items']:,}")
    print(f" Missing in OSM:   {summary['total_missing']:,} (🔴 needs mapping)")
    print(f" ML Candidates:    {summary['total_candidates']:,} (🟡 needs tag linkage)")
    print(f" Fully Linked:     {summary['total_linked']:,} (🟢 already in OSM)")
    print(f" Filtered Noise:   {summary['total_filtered_non_physical']:,} (🚫 events/non-physical purged)")
    if "reverse_totals" in summary:
        rt = summary["reverse_totals"]
        print(f" Reverse Tagged:   {rt['total_tagged']:,}")
        print(f" High Back-links:  {rt['missing_backlink_high']:,} (🟢 1-click stageable to Wikidata)")
        print(f" Broken OSM Tags:  {rt['broken_osm_tag']:,} (🔴 needs OSM tag fix)")
        print(f" Conflicts:        {rt['conflict']:,} (⚠️ multi-tag / ID mismatch)")
    print(f" Summary Saved:    {summary_file}")
    print(f" Progress Saved:   {progress_file}")
    print("==================================================")

if __name__ == "__main__":
    main()
