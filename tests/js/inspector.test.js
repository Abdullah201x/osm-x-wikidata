import { readFileSync } from 'node:fs';
import { it, expect, vi, beforeEach, describe } from 'vitest';
import { loadScript, jsonResponse } from './load-script.js';

// The real page markup with the real app and its helpers; only the map, Wikidata and OSM writes are stubbed.
const page = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html').body;
page.querySelectorAll('script').forEach((s) => s.remove());

loadScript('translations.js', ['TRANSLATIONS', 'i18n']);
loadScript('arabic_utils.js', ['ArabicUtils']);
loadScript('tools.js', ['MappingTools', 'escapeHtml', 'icon', 'safeUrl', 'commonsImageUrl', 'linkPairHtml']);
loadScript('notify.js', ['Notify']);
loadScript('import_access.js', ['ImportAccess']);
loadScript('tag_generator.js', ['TagGenerator']);
loadScript('osm_oauth.js', ['OsmAuth']);
loadScript('live_verify.js', ['LiveVerifier']);
loadScript('batch_manager.js', ['BatchManager']);
loadScript('wikidata_labels.js', ['WikidataLabels']);
loadScript('reverse_reasons.js', ['ReverseReasons']);

const resolved = new Set();
Object.assign(globalThis, {
  MapController: Object.fromEntries(
    ['renderItems', 'renderReverseItems', 'flyTo', 'setView', 'clearCandidatesFromMap', 'switchBasemap'].map((k) => [k, () => {}])
  ),
  WikidataAuth: { isAuthenticated: () => true, getUser: () => null },
  WikidataEdit: { isReverseResolved: (k) => resolved.has(k), getBatchId: () => 'b' },
  TagRepairDialog: {},
  ConfirmDialog: { ask: async () => true },
});

const { app } = loadScript('app.js', ['app'], `
  const app = {
    reset() {
      currentMode = 'forward'; currentCountry = 'sa'; currentLang = 'en'; searchQuery = '';
      selectedItem = window.selectedItem = lastVisitedItem = null; selectedItemIndex = -1;
      activeStatusFilter = 'all'; activeReverseKind = 'all';
      activeReverseConfidence = new Set(['high', 'medium']);
      loadedDataset = loadedReverseDataset = summaryData = null;
    },
    forward(items, status = 'all') { loadedDataset = { items }; activeStatusFilter = status; applyFilters(); },
    reverse(items) { currentMode = 'reverse'; loadedReverseDataset = { counts: {}, items }; applyReverseFilters(); },
    search(q) { searchQuery = q; applyReverseFilters(); return filteredReverseItems.length; },
    pick(i) { currentMode === 'reverse' ? selectReverseItem(filteredReverseItems[i]) : selectItem(filteredItems[i]); },
    get selected() { return selectedItem; },
    get shown() { return currentMode === 'reverse' ? filteredReverseItems : filteredItems; },
    get tiers() { return [...activeReverseConfidence]; },
    stepItem, loadCountry, switchMode, setLanguage, setupEventListeners, openNoteModal, closeInspector,
  };`);

const place = (q, status = 1, extra = {}) =>
  Object.assign([q, 24, 46, 1, status, '', `Place ${q}`, '', `n${q}`, '90% Match | x', '', '', '', '', ''], extra);
const issue = (id, extra = {}) => ({
  osm_type: 'n', osm_id: id, qid: `Q${id}`, kind: 'missing_backlink', confidence: 0.9, reasons: [],
  suggested_fix: { target: 'wikidata', action: 'add_claim', property: 'P11693', value: String(id) },
  osm: { name: `Node ${id}`, lat: 24, lon: 46 }, wikidata: {}, ...extra,
});
const osmFix = (fix) => issue(1, { kind: 'conflict', suggested_fix: { target: 'osm', ...fix } });
const $ = (s) => document.querySelector(s);
const title = () => $('#inspector-content h2')?.textContent;
const toasts = () => $('#toast-region')?.textContent ?? '';
const settle = () => new Promise((r) => setTimeout(r));
const deferred = () => {
  let resolve;
  return { promise: new Promise((r) => { resolve = r; }), resolve: (v) => resolve(v) };
};

beforeEach(() => {
  document.body.innerHTML = page.innerHTML;
  document.querySelectorAll('.modal-overlay').forEach((m) => { m.style.display = 'none'; });
  localStorage.clear();
  LiveVerifier._cache = null;
  resolved.clear();
  app.reset();
  Object.keys(MapController).forEach((k) => { MapController[k] = vi.fn(); });
  OsmAuth.isLoggedIn = () => true;
  globalThis.fetch = vi.fn(async () => { throw new Error('offline'); });
  globalThis.confirm = () => true;
});

describe('a late answer never touches the item opened meanwhile', () => {
  it.each([['forward', '#btn-wd-enrich-check'], ['reverse', '#btn-live-verify']])('verify in %s mode', async (mode, button) => {
    app[mode](mode === 'forward' ? [place(1, 2), place(2, 2)] : [issue(1), issue(2)]);
    const answer = deferred();
    globalThis.fetch = vi.fn(() => answer.promise);
    app.pick(0);
    $(button).click();
    app.pick(1);
    answer.resolve(jsonResponse({ wikidata: { missing_constraints: ['P625'] } }));
    await settle();
    expect($('#wd-enrich-slot').innerHTML).toBe('');
  });

  it('back-link push', async () => {
    app.reverse([issue(1), issue(2)]);
    const push = deferred();
    WikidataEdit.addOsmBacklink = () => push.promise;
    app.pick(0);
    $('#btn-wd-add-claim').click();
    app.pick(1);
    resolved.add('node1:Q1:missing_backlink');
    push.resolve({});
    await settle();
    expect(title()).toBe('Node 2');
    expect(app.shown).toHaveLength(1);
  });

  it('OSM repair keeps the open item and still reports the changeset', async () => {
    app.reverse([osmFix({ action: 'remove_tag', tag: 'wikidata' }), issue(2)]);
    const push = deferred();
    OsmAuth.previewOsmTagRepair = async () => ({});
    TagRepairDialog.open = () => push.promise;
    app.pick(0);
    $('#btn-osm-repair-tag').click();
    await settle();
    app.pick(1);
    push.resolve({ changesetId: 77, changesetUrl: 'https://osm.test/changeset/77' });
    await settle();
    expect(title()).toBe('Node 2');
    expect(toasts()).toContain('77');
  });
});

describe('deleted and redirected Wikidata items are not "Verified"', () => {
  it.each([
    [{ exists: false, status: 'missing' }, 'Q1 is deleted'],
    [{ exists: true, status: 'redirected', redirect_to: 'Q42' }, 'Q1 redirects to Q42'],
  ])('%o', async (body, message) => {
    globalThis.fetch = vi.fn(async () => jsonResponse(body));
    app.reverse([issue(1)]);
    app.pick(0);
    $('#btn-live-verify').click();
    await settle();
    expect(toasts()).toContain(message);
    expect($('#btn-live-verify').textContent).not.toContain('Verified');
    expect($('#wd-enrich-slot').innerHTML).toBe('');
  });
});

describe('OSM repair button', () => {
  it.each([
    [{ action: 'review_duplicate' }],
    [{ action: 'review' }],
    [{ action: 'replace_tag', tag: 'wikidata', value: '' }],
  ])('is not offered for %o', (fix) => {
    app.reverse([osmFix(fix)]);
    app.pick(0);
    expect($('#btn-osm-repair-tag')).toBeNull();
    expect($('.reverse-action-card').textContent).toContain('manual review');
  });

  it.each([
    [{ action: 'replace_tag', value: 'Q5' }],
    [{ action: 'normalize_qid', value: 'Q5' }],
    [{ action: 'migrate_tag', from_tag: 'wikidata', to_tag: 'brand:wikidata', value: 'Q5' }],
    [{ action: 'remove_tag', tag: 'wikidata' }],
  ])('is offered for %o', (fix) => {
    app.reverse([osmFix(fix)]);
    app.pick(0);
    expect($('#btn-osm-repair-tag')).not.toBeNull();
  });
});

it('a batch uploaded from Reverse QA reports success and leaves the reverse map alone', async () => {
  BatchManager.add(place(1), 'n1', 'A', {}, 'sa');
  OsmAuth.linkOsmElementsBatch = async () => ({
    successCount: 1, failCount: 0, changesetId: 9, changesetUrl: 'https://osm.test/changeset/9',
    results: [{ qid: 'Q1', osmRef: 'n1', success: true }],
  });
  app.forward([place(1)]);
  app.reverse([issue(9)]);
  app.pick(0);
  MapController.renderItems.mockClear();
  BatchManager.openModal();
  await BatchManager.executeUpload();
  expect($('.batch-success-box')).not.toBeNull();
  expect(MapController.renderItems).not.toHaveBeenCalled();
  expect(title()).toBe('Node 9');
});

it('changing country closes the old place and its markers before the new data arrives', async () => {
  app.forward([place(1), place(2)]);
  app.pick(1);
  const answer = deferred();
  globalThis.fetch = vi.fn(() => answer.promise);
  const loading = app.loadCountry('qa');
  expect($('#inspector-content').innerHTML).toBe('');
  expect(MapController.renderItems.mock.lastCall[0]).toEqual([]);
  answer.resolve(jsonResponse({ items: [place(21), place(22), place(23)] }));
  await loading;
  app.stepItem(1);
  expect(app.selected[0]).toBe(21);
  expect(window.location.hash).toBe('#country=qa&qid=Q21');
});

describe('next and previous keep their place', () => {
  const resolveMiddle = async () => {
    app.reverse([issue(1), issue(2), issue(3), issue(4)]);
    WikidataEdit.addOsmBacklink = async () => { resolved.add('node2:Q2:missing_backlink'); return {}; };
    app.pick(1);
    $('#btn-wd-add-claim').click();
    await settle();
    expect(app.selected).toBeNull();
  };
  it.each([[1, 'Q3'], [-1, 'Q1']])('after a reverse item is resolved (step %i)', async (dir, qid) => {
    await resolveMiddle();
    app.stepItem(dir);
    expect(app.selected.qid).toBe(qid);
  });

  it('after closing the place panel', () => {
    app.forward([place(1), place(2), place(3)]);
    app.pick(1);
    app.closeInspector();
    app.stepItem(1);
    expect(app.selected[0]).toBe(3);
  });
});

it('a single link keeps its place in the list and shows the changeset', async () => {
  OsmAuth.linkOsmElement = vi.fn(async () => ({ changesetId: 77, changesetUrl: 'https://osm.test/changeset/77' }));
  app.forward([1, 2, 3, 4, 5].map((q) => place(q)), 1);
  app.pick(2);
  $('#btn-single-link-trigger').click();
  $('#btn-confirm-single-link').click();
  await settle();
  expect($('#toast-region a[href$="/changeset/77"]')).not.toBeNull();
  app.stepItem(1);
  expect(app.selected[0]).toBe(4);
});

it('an expired session is explained, not shown as a code', async () => {
  OsmAuth.linkOsmElement = async () => { throw new Error('AUTH_EXPIRED'); };
  app.forward([place(1)]);
  app.pick(0);
  $('#btn-single-link-trigger').click();
  $('#btn-confirm-single-link').click();
  await settle();
  expect(toasts()).toContain('session has expired');
  expect(toasts()).not.toContain('AUTH_EXPIRED');
});

it('double-clicking the note button posts one public note', async () => {
  const sent = deferred();
  OsmAuth.submitNote = vi.fn(() => sent.promise);
  app.openNoteModal(24, 46, 'A', 'Q1');
  $('#btn-submit-note-confirm').click();
  $('#btn-submit-note-confirm').click();
  expect(OsmAuth.submitNote).toHaveBeenCalledOnce();
  sent.resolve();
  await settle();
  expect($('#btn-submit-note-confirm').disabled).toBe(false);
});

describe('reverse filters', () => {
  it('the Medium chip hides medium-confidence items', () => {
    app.setupEventListeners();
    app.reverse([issue(1), issue(2, { confidence: 0.7 })]);
    $('#chip-rev-med').click();
    expect(app.tiers).toEqual(['high']);
    expect(app.shown.map((i) => i.qid)).toEqual(['Q1']);
    expect($('#chip-rev-med').getAttribute('aria-pressed')).toBe('false');
  });

  it('search covers every name, with Arabic spelling variants', () => {
    app.reverse([issue(1, {
      osm: { name: 'King Fahd Mosque', name_ar: 'مسجد الملك فهد' },
      wikidata: { name_ar: 'جامع الإمارة', name_en: 'Fahd Grand Mosque' },
    })]);
    for (const q of ['king fahd', 'الملك فهد', 'grand', 'جامع الاماره', 'Q1']) expect(app.search(q), q).toBe(1);
    expect(app.search('museum')).toBe(0);
  });

  it('the chosen kind goes into the URL', () => {
    app.setupEventListeners();
    app.reverse([issue(1)]);
    $('[data-kind="conflict"]').click();
    expect(window.location.hash).toContain('kind=conflict');
    expect($('[data-kind="conflict"]').getAttribute('aria-pressed')).toBe('true');
    expect($('[data-kind="all"]').getAttribute('aria-pressed')).toBe('false');
  });
});

it('switching language in Reverse QA keeps the reverse labels', async () => {
  globalThis.fetch = vi.fn(async () => jsonResponse({ counts: {}, items: [issue(1)] }));
  await app.switchMode('reverse');
  app.setLanguage('ar');
  const label = $('#stat-missing-lbl');
  expect(label.innerText).toBe(TRANSLATIONS.ar.statReverseBacklinks);
  expect($('#review-remaining').textContent).toContain('بحاجة لمراجعة');
});

it('reverse reasons are shown in the active language', () => {
  app.reverse([issue(1, { reasons: ['Wikidata lacks coordinate location (P625)', 'something new'] })]);
  app.setLanguage('ar');
  app.pick(0);
  const text = $('.reverse-reasons-list').textContent;
  expect(text).toContain(ReverseReasons.localize('Wikidata lacks coordinate location (P625)', 'ar'));
  expect(text).toContain('something new');
});

it('a broken wikidata tag value cannot inject markup', () => {
  app.reverse([issue(1, { qid: 'Q1"><a id="evil" href="//evil.test">x</a>', kind: 'broken_osm_tag', suggested_fix: null })]);
  app.pick(0);
  expect($('#evil')).toBeNull();
});

it('the photo preview is a named button that opens the lightbox', () => {
  app.forward([place(1, 1, { 10: 'https://commons.wikimedia.org/wiki/Special:FilePath/A.jpg' })]);
  app.pick(0);
  const button = $('#inspector-content button.photo-zoom-btn');
  expect(button.getAttribute('aria-label')).toContain('Place 1');
  button.click();
  expect($('#image-lightbox-modal').style.display).toBe('flex');
});
