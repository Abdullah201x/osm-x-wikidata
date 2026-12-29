/**
 * Builds pipeline/nsi_index.json: the brands and operators of the Name Suggestion Index (NSI) that
 * are valid in a GCC country. Uses NSI's own loader, so items, ids and templates are what NSI publishes.
 *
 *   bun tools/build_nsi_index.ts [path/to/name-suggestion-index]
 *
 * Default NSI checkout: ../name-suggestion-index, or NSI_REPO_PATH. Run `bun install` in it first.
 * With --parity <file> it also writes what NSI's own matcher answers, for tools/nsi_parity.py.
 */
import * as path from 'node:path';
import * as fs from 'node:fs';

const PROJECT_DIR = path.resolve(import.meta.dir, '..');
const args = process.argv.slice(2);
const parityAt = args.indexOf('--parity');
const parityFile = parityAt >= 0 ? path.resolve(args.splice(parityAt, 2)[1]) : null;
const NSI_DIR = path.resolve(args[0] || process.env.NSI_REPO_PATH || path.join(PROJECT_DIR, '..', 'name-suggestion-index'));
const OUT_FILE = path.join(PROJECT_DIR, 'pipeline', 'nsi_index.json');

const COUNTRIES = ['SA', 'AE', 'KW', 'QA', 'BH', 'OM'];
const TREES = ['brands', 'operators'];  // flags and transit networks are not places
const STEP = 0.2;  // degrees between the points that decide where an item is valid

if (!fs.existsSync(path.join(NSI_DIR, 'data', 'brands'))) {
  console.error(`No NSI checkout at ${NSI_DIR} (expected data/brands in it).`);
  process.exit(1);
}

// NSI reads ./config and ./data relative to the working directory at import time.
process.chdir(NSI_DIR);
const fromNsi = (...parts: string[]) => import(path.join(NSI_DIR, ...parts));
const readJSON = (...parts: string[]) => JSON.parse(fs.readFileSync(path.join(NSI_DIR, ...parts), 'utf8'));
const { fileTree } = await fromNsi('lib', 'file_tree.ts');
const locoModule = await fromNsi('node_modules', '@rapideditor', 'location-conflation', 'dist', 'js', 'location-conflation.mjs');
const LocationConflation = locoModule.LocationConflation ?? locoModule.default;
const { iso1A2Code } = await fromNsi('node_modules', '@rapideditor', 'country-coder', 'dist', 'country-coder.mjs');
const JSON5 = (await fromNsi('node_modules', 'json5')).default;
const geojsonRewind = (await fromNsi('node_modules', '@mapbox', 'geojson-rewind')).default;
const geojsonPrecision = (await fromNsi('node_modules', 'geojson-precision')).default;

// Straight from ./features, as NSI's build does: dist/ can be older than ./data.
const features: any[] = [];
for (const file of new Bun.Glob('./features/**/*.geojson').scanSync()) {
  let feature = geojsonPrecision(geojsonRewind(JSON5.parse(fs.readFileSync(file, 'utf8')), true), 5);
  if (feature.type === 'FeatureCollection' && feature.features?.length === 1) feature = feature.features[0];
  feature.id = path.basename(file).toLowerCase();
  features.push(feature);
}
const loco = new LocationConflation({ type: 'FeatureCollection', features });
const cache: any = {};
await fileTree.read(cache, loco);
fileTree.expandTemplates(cache, loco);

const allItems: any[] = Object.values<any>(cache.path).flatMap((category) => category.items || []);
loco.registerLocationSets(allItems);

// Is a locationSet valid in all of a country? country-coder draws the borders for iD too.
const pointsIn: Record<string, number> = Object.fromEntries(COUNTRIES.map((cc) => [cc, 0]));
const validAt = new Map<string, Record<string, number>>();  // locationSetID -> country -> points
for (let lon = 34 + STEP / 2; lon < 60; lon += STEP) {
  for (let lat = 16 + STEP / 2; lat < 33; lat += STEP) {
    const cc = iso1A2Code([lon, lat]);
    if (!cc || !COUNTRIES.includes(cc)) continue;
    pointsIn[cc]++;
    for (const setID of loco.locationSetsAt([lon, lat]).keys()) {
      if (!validAt.has(setID)) validAt.set(setID, {});
      const points = validAt.get(setID)!;
      points[cc] = (points[cc] || 0) + 1;
    }
  }
}

const categories: Record<string, any> = {};
let kept = 0;
const partial: string[] = [];
for (const [tkv, category] of Object.entries<any>(cache.path)) {
  if (!TREES.includes(tkv.split('/')[0])) continue;
  const items: any[] = [];
  for (const item of category.items || []) {
    const points = validAt.get(item.locationSetID) || {};
    const countries = COUNTRIES.filter((cc) => points[cc] && points[cc] === pointsIn[cc]);
    if (Object.keys(points).length > countries.length) partial.push(item.id);
    if (!countries.length) continue;
    items.push({
      id: item.id, displayName: item.displayName, tags: item.tags,
      area: loco.getLocationSetArea(item.locationSetID) ?? null,
      matchNames: item.matchNames, matchTags: item.matchTags, preserveTags: item.preserveTags,
      countries,
    });
  }
  kept += items.length;
  const { exclude, preserveTags } = category.properties || {};
  categories[tkv] = { properties: { exclude, preserveTags }, items };
}

// The table behind NSI's simplify(), so that Python simplifies names the same way.
const source = fs.readFileSync(path.join(NSI_DIR, 'node_modules', 'diacritics', 'index.js'), 'utf8');
const mod: any = { exports: {} };
new Function('module', 'exports', `${source}\nmodule.exports.__list = replacementList;`)(mod, mod.exports);
const diacritics: Record<string, string> = {};
for (const entry of mod.exports.__list) for (const ch of entry.chars) diacritics[ch] = entry.base;

const trees = readJSON('config', 'trees.json').trees;
const commit = Bun.spawnSync(['git', 'rev-parse', '--short', 'HEAD'], { cwd: NSI_DIR }).stdout.toString().trim();
const output = {
  meta: {
    source: 'https://github.com/osmlab/name-suggestion-index',
    license: 'BSD-3-Clause, Copyright 2026, name-suggestion-index contributors',
    nsi_version: readJSON('package.json').version, nsi_commit: commit,
  },
  trees: Object.fromEntries(TREES.map((t) => [t, trees[t]])),
  matchGroups: readJSON('config', 'matchGroups.json').matchGroups,
  genericWords: readJSON('config', 'genericWords.json').genericWords,
  replacements: readJSON('config', 'replacements.json').replacements,
  diacritics,
  categories,
};
fs.writeFileSync(OUT_FILE, `${JSON.stringify(output)}\n`);
console.log(`NSI ${output.meta.nsi_version} @ ${commit}: ${kept} items valid in the GCC.`);
if (partial.length) console.warn('Left out where they are valid in only part of a country:', partial);
console.log(`Wrote ${OUT_FILE} (${(fs.statSync(OUT_FILE).size / 1e6).toFixed(1)} MB)`);

if (parityFile) {
  const { Matcher } = await fromNsi('lib', 'matcher.ts');
  const wanted = Object.fromEntries(Object.entries(cache.path).filter(([tkv]) => tkv in categories));
  const matcher = new Matcher();
  matcher.buildMatchIndex(wanted);
  matcher.buildLocationIndex(wanted, loco);
  const capitals: Record<string, [number, number]> = {
    SA: [46.6753, 24.7136], AE: [54.3705, 24.4539], KW: [47.9774, 29.3759], QA: [51.531, 25.2854], BH: [50.55, 26.16], OM: [58.4059, 23.588],
  };
  const extra = ['صيدلية', 'Pharmacy', 'مطعم', 'Starbucks Olaya', 'النهدي', 'unknown', 'Shell', 'Café & Co.'];
  const cases: any[] = [];
  for (const [tkv, category] of Object.entries<any>(categories)) {
    const [, k, v] = tkv.split('/');
    const names = new Set<string>(extra);
    for (const { displayName, tags } of category.items) {
      for (const name of [displayName, tags.name, tags['name:en'], tags['name:ar'], tags.brand, tags.operator]) if (name) names.add(name);
    }
    for (const name of names) {
      for (const [cc, at] of Object.entries(capitals)) {
        const hits = (matcher.match(k, v, name, at) || []).map((h: any) => [h.match, h.itemID ?? null, h.kv ?? null]);
        cases.push([k, v, name, cc, hits]);
      }
    }
  }
  fs.writeFileSync(parityFile, JSON.stringify(cases));
  console.log(`Wrote ${cases.length} answers of NSI's matcher to ${parityFile}`);
}
