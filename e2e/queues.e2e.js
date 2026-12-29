import { test, expect } from '@playwright/test';
import { guardPage, openApp } from './helpers.js';

const osm = { name: 'الزلاق', name_ar: 'الزلاق', name_en: 'Zallaq', lat: 26.05, lon: 50.49, main_key: 'place', main_val: 'village' };
const DATA = {
  country: 'BH', generated_at: '2026-12-29T00:00:00Z',
  counts: { total_tagged: 1, missing_backlink: 1, broken_osm_tag: 0, conflict: 0, review_gap: 0, missing_tags: 1, no_item: 1, brand_tags: 1, place_issue: 1 },
  items: [
    { osm_type: 'n', osm_id: 1, qid: 'Q1', kind: 'missing_backlink', confidence: 0.9, reasons: [], osm, wikidata: {},
      suggested_fix: { target: 'wikidata', action: 'add_claim', property: 'P11693', value: '1' } },
    { osm_type: 'n', osm_id: 2, qid: 'Q2', kind: 'missing_tags', subkind: 'from_wikidata', confidence: 0.8, osm, wikidata: { name_en: 'Zallaq' },
      reasons: ['The linked Wikidata item has names this element lacks'],
      suggested_fix: { target: 'osm', action: 'check_names', tags: { 'name:ar': 'الزلاق', 'name:en': 'Zallaq' } } },
    { osm_type: 'n', osm_id: 3, qid: '', kind: 'no_item', subkind: 'village', confidence: 0.5, osm, wikidata: null,
      reasons: ['No similar Wikidata item within 5 km'],
      suggested_fix: { target: 'wikidata', action: 'create_item' } },
    { osm_type: 'n', osm_id: 4, qid: 'Q37158', kind: 'brand_tags', subkind: 'missing_brand', confidence: 0.7,
      osm: { ...osm, name: 'Starbucks Zallaq', name_ar: '', name_en: '', main_key: 'amenity', main_val: 'cafe' },
      wikidata: { qid: 'Q37158', name_ar: 'ستاربكس', name_en: 'Starbucks' },
      reasons: ['The Name Suggestion Index lists this name as Starbucks', 'Only the first words of the name are the brand'],
      suggested_fix: { target: 'osm', action: 'add_tags', tag: 'brand:wikidata', value: 'Q37158', tags: { brand: 'Starbucks', 'brand:wikidata': 'Q37158' } } },
    { osm_type: 'n', osm_id: 5, qid: '', kind: 'place_issue', subkind: 'duplicate_place', confidence: 0.8, osm, wikidata: null,
      reasons: ['Another place with this name is 111 m away: w77 (place=village)', 'Only w77 is linked to an item: Q2'],
      suggested_fix: { target: 'review', action: 'merge_places', value: 'w77' } },
  ],
};

for (const lang of ['ar', 'en']) {
  test(`missing names and places without an item (${lang})`, async ({ page, baseURL }) => {
    const guard = await guardPage(page, baseURL);
    await page.route('**/data/reverse_bh.json*', (route) => route.fulfill({ json: DATA }));
    await page.route('https://www.wikidata.org/w/api.php*', (route) => route.fulfill({
      headers: { 'access-control-allow-origin': '*' }, json: { search: [{ id: 'Q77', label: 'Zallaq', description: 'village in Bahrain' }] },
    }));
    await openApp(page, { lang, mode: 'reverse', country: 'bh' });
    await expect(page.locator('#visible-count')).toHaveText('1');

    await page.locator('.reverse-filter-btn[data-kind="missing_tags"]').click();
    await page.locator('#btn-review-next').click();
    const card = page.locator('.reverse-action-card');
    await expect(card).toContainText('name:en=Zallaq');
    await expect(page.locator('#btn-osm-repair-tag')).toHaveCount(0);

    await page.locator('.reverse-filter-btn[data-kind="no_item"]').click();
    await page.locator('#btn-review-next').click();
    await expect(card.locator('a[href$="/wiki/Special:NewItem"]')).toBeVisible();
    await expect(card.locator('a[href*="quickstatements"]')).toHaveCount(0);
    await expect(page.locator('#existing-items a[href$="/wiki/Q77"]')).toHaveCount(1);
    await expect(page.locator('#inspector-content a[href$="/wiki/"]')).toHaveCount(0);

    expect(await guard.collectCsp()).toEqual([]);
    expect(guard.seen.pageErrors).toEqual([]);
  });
}

for (const lang of ['ar', 'en']) {
  test(`brands and duplicate places (${lang})`, async ({ page, baseURL }) => {
    const guard = await guardPage(page, baseURL);
    await page.route('**/data/reverse_bh.json*', (route) => route.fulfill({ json: DATA }));
    await openApp(page, { lang, mode: 'reverse', country: 'bh' });
    const card = page.locator('.reverse-action-card');

    await page.locator('.reverse-filter-btn[data-kind="brand_tags"]').click();
    await page.locator('#btn-review-next').click();
    await expect(card).toContainText('brand:wikidata=Q37158');
    await expect(page.locator('#btn-osm-repair-tag')).toBeVisible();
    await expect(page.locator('.reverse-reasons-list')).toContainText('Name Suggestion Index');

    await page.locator('.reverse-filter-btn[data-kind="place_issue"]').click();
    await page.locator('#btn-review-next').click();
    await expect(card.locator('a[href="https://www.openstreetmap.org/way/77"]')).toBeVisible();
    await expect(page.locator('#btn-osm-repair-tag')).toHaveCount(0);

    expect(await guard.collectCsp()).toEqual([]);
    expect(guard.seen.pageErrors).toEqual([]);
  });
}
