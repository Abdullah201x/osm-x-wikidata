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
loadScript('suggestion_feedback.js', ['SuggestionFeedback']);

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
    kind(k) { activeReverseKind = k; applyReverseFilters(); },
    setEvidence(match_evidence) { loadedDataset.match_evidence = match_evidence; },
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

  it.each([['forward', '#btn-wd-enrich-check'], ['reverse', '#btn-live-verify']])('missing coordinates get a note and no button (%s)', async (mode, button) => {
    app[mode](mode === 'forward' ? [place(1, 2)] : [issue(1)]);
    globalThis.fetch = vi.fn(async () => jsonResponse({ wikidata: { missing_constraints: ['P625'] } }));
    app.pick(0);
    $(button).click();
    await vi.waitFor(() => expect($('#wd-enrich-p625-row')).toBeTruthy());
    expect($('#wd-enrich-p625-row').textContent).toContain('not from OSM');
    expect($('#wd-enrich-slot button')).toBeNull();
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

it('the lightbox links to the Commons page of a file with reserved characters in its name', () => {
  app.forward([place(1, 1, { 10: 'https://commons.wikimedia.org/wiki/Special:FilePath/Fort%20%231%3F.jpg' })]);
  app.pick(0);
  $('#inspector-content button.photo-zoom-btn').click();
  expect($('#lightbox-commons-link').href).toBe('https://commons.wikimedia.org/wiki/File:Fort%20%231%3F.jpg');
});

describe('marking a suggestion as wrong', () => {
  const repair = (id = 1) => issue(id, { kind: 'conflict', suggested_fix: { target: 'osm', action: 'remove_tag', tag: 'wikidata' } });
  const reasons = () => [...document.querySelectorAll('[data-wrong-reason]')].map((b) => b.dataset.wrongReason);
  const reject = async (reason) => { $(`[data-wrong-reason="${reason}"]`).click(); await settle(); };
  const sent = () => fetch.mock.calls.map(([url, init]) => [url, JSON.parse(init.body)]);

  beforeEach(() => {
    localStorage.setItem('osm_access_token', 'TOK');
    globalThis.fetch = vi.fn(async () => jsonResponse({ status: 'saved' }));
  });

  it('sends the report, hides the finding, and undo brings it back', async () => {
    app.reverse([repair(1), issue(2)]);
    app.pick(0);
    expect(reasons()).toEqual(['link_is_right', 'wrong_fix', 'other']);
    await reject('link_is_right');

    const report = { osm_type: 'n', osm_id: 1, qid: 'Q1', kind: 'conflict', reason: 'link_is_right' };
    expect(sent()).toEqual([['/api/v1/feedback', { ...report, withdraw: false }]]);
    expect(fetch.mock.calls[0][1].headers.Authorization).toBe('Bearer TOK');
    expect(app.shown.map((i) => i.osm_id)).toEqual([2]);
    expect(app.selected).toBeNull();

    $('.toast-action').click();
    await settle();
    expect(sent()[1][1]).toEqual({ ...report, withdraw: true });
    expect(app.shown).toHaveLength(2);
    expect(title()).toBe('Node 1');
  });

  it('a different fix for the same element is shown again', async () => {
    app.reverse([repair(1)]);
    app.pick(0);
    await reject('wrong_fix');
    app.reverse([repair(1)]);
    expect(app.shown).toHaveLength(0);
    app.reverse([osmFix({ action: 'migrate_tag', to_tag: 'buried:wikidata', value: 'Q1' })]);
    expect(app.shown).toHaveLength(1);
  });

  it('a rejected candidate leaves the list and the upload batch', async () => {
    app.forward([place(1), place(2)]);
    BatchManager.add(app.shown[0], 'n1');
    BatchManager.add(app.shown[1], 'n2');
    app.pick(0);
    expect(reasons()).toEqual(['not_same_place', 'other']);
    await reject('not_same_place');
    expect(sent()[0][1]).toMatchObject({ osm_type: 'n', osm_id: 1, qid: 'Q1', kind: 'candidate' });
    expect(app.shown.map((i) => i[0])).toEqual([2]);
    expect(BatchManager.getStagedItems().map((s) => s.qid)).toEqual(['Q2']);
  });

  it.each([[503, 'Could not save'], [401, 'session has expired'], [404, 'no longer in the current data']])(
    'HTTP %i keeps the finding and says why', async (status, message) => {
      globalThis.fetch = vi.fn(async () => jsonResponse({}, { status, ok: false }));
      app.reverse([repair(1)]);
      app.pick(0);
      await reject('other');
      expect(app.shown).toHaveLength(1);
      expect(toasts()).toContain(message);
      expect($('[data-wrong-reason="other"]').disabled).toBe(false);
    });

  it('a late answer leaves the item opened meanwhile alone', async () => {
    const answer = deferred();
    globalThis.fetch = vi.fn(() => answer.promise);
    app.reverse([repair(1), issue(2)]);
    app.pick(0);
    $('[data-wrong-reason="other"]').click();
    app.pick(1);
    answer.resolve(jsonResponse({}));
    await settle();
    expect(title()).toBe('Node 2');
    expect(app.shown).toHaveLength(1);
  });

  it('asks for a login first and sends nothing', async () => {
    OsmAuth.isLoggedIn = () => false;
    OsmAuth.startLogin = vi.fn();
    app.reverse([repair(1)]);
    app.pick(0);
    await reject('other');
    expect(OsmAuth.startLogin).toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('linked places and review-only findings have nothing to reject', () => {
    app.forward([place(1, 2)]);
    app.pick(0);
    expect(reasons()).toEqual([]);
    expect(SuggestionFeedback.suggestionOf(issue(1, { kind: 'review_gap' }))).toBeNull();
  });
});

describe('the optional queues', () => {
  const gap = issue(1, { kind: 'missing_tags', suggested_fix: { target: 'osm', action: 'check_names', tags: { 'name:ar': 'جازان' } } });
  const fresh = issue(2, {
    kind: 'no_item', qid: '', wikidata: null,
    osm: { name: 'الزلاق', name_ar: 'الزلاق', name_en: 'Zallaq', lat: 26, lon: 50 },
    suggested_fix: { target: 'wikidata', action: 'create_item' },
  });

  it('show only when chosen', () => {
    app.reverse([gap, fresh, issue(3)]);
    expect(app.shown.map((i) => i.osm_id)).toEqual([3]);
    app.kind('no_item');
    expect(app.shown).toEqual([fresh]);
  });

  it('missing names are a hint to check: no button copies them', () => {
    app.reverse([gap]);
    app.kind('missing_tags');
    app.pick(0);
    const card = $('.reverse-action-card');
    expect(card.textContent).toContain('name:ar=جازان');
    expect(card.textContent).toContain('Do not copy them');
    expect($('#btn-osm-repair-tag')).toBeNull();
    expect($('#btn-reverse-id')).toBeTruthy();
  });

  it('lists the items a live search finds before the mapper creates one', async () => {
    const answers = [async () => [{ id: 'Q7', label: '<b>Zallaq', description: 'village' }], async () => { throw new Error('down'); }];
    for (const [answer, text] of [[answers[0], '<b>Zallaq'], [async () => [], 'found no item'], [answers[1], 'Could not search']]) {
      WikidataEdit.searchAdminEntities = answer;
      app.reverse([fresh]);
      app.kind('no_item');
      app.pick(0);
      await vi.waitFor(() => expect($('#existing-items').textContent).toContain(text));
    }
    delete WikidataEdit.searchAdminEntities;
  });

  it('a place without an item opens a search and a blank item, with nothing from OSM in it', () => {
    app.reverse([fresh]);
    app.kind('no_item');
    app.pick(0);
    const links = [...document.querySelectorAll('#inspector-content a')].map((a) => a.href);
    expect(links).toContain('https://www.wikidata.org/wiki/Special:NewItem');
    expect(links.filter((h) => /quickstatements|\/wiki\/(null|undefined)?$/.test(h))).toEqual([]);
    expect(document.querySelector('[data-wrong-reason="has_item"]')).toBeTruthy();
  });
});

describe('brands and places', () => {
  const add = (n, kind, tag, extra) => issue(n, {
    kind, qid: 'Q9', suggested_fix: { target: 'osm', action: 'add_tags', tag, value: 'Q9', tags: { ...extra, [tag]: 'Q9' } } });
  const brand = add(1, 'brand_tags', 'brand:wikidata', { brand: '<b>Kudu' });
  const label = add(2, 'place_issue', 'wikidata');
  const twin = issue(3, {
    kind: 'place_issue', qid: '', suggested_fix: { target: 'review', action: 'merge_places', value: 'w77' } });
  const other = issue(4, {
    kind: 'brand_tags', suggested_fix: { target: 'review', action: 'review', tag: 'brand:wikidata', value: 'Q8' } });

  it('show only when chosen', () => {
    app.reverse([brand, label, issue(5)]);
    expect(app.shown.map((i) => i.osm_id)).toEqual([5]);
  });

  it.each([[brand, 'brand:wikidata', 'name-suggestion-index'], [label, 'wikidata', undefined]])(
    'the add button previews the tags against an element without them', async (finding, fromTag, source) => {
      OsmAuth.isLoggedIn = () => true;
      OsmAuth.previewOsmTagRepair = vi.fn(async () => ({}));
      TagRepairDialog.open = vi.fn(async () => null);
      app.reverse([finding]);
      app.kind(finding.kind);
      app.pick(0);
      expect($('.reverse-action-card').textContent).toContain(`${fromTag}=Q9`);
      $('#btn-osm-repair-tag').click();
      await vi.waitFor(() => expect(TagRepairDialog.open).toHaveBeenCalled());
      const [, type, opts] = OsmAuth.previewOsmTagRepair.mock.calls[0];
      expect([type, opts.fromTag, opts.expectedValue, opts.source]).toEqual(['add', fromTag, '', source]);
      expect(opts.tags).toEqual(finding.suggested_fix.tags);
    });

  it('a second place and a differing brand are for a person to judge', () => {
    app.reverse([twin, other]);
    app.kind('place_issue');
    app.pick(0);
    expect($('.reverse-action-card a').href).toBe('https://www.openstreetmap.org/way/77');
    expect($('#btn-osm-repair-tag')).toBeNull();
    app.kind('brand_tags');
    app.pick(0);
    expect($('.reverse-action-card').textContent).toContain('brand:wikidata=Q8');
    expect($('#btn-osm-repair-tag')).toBeNull();
    expect(document.querySelector('[data-wrong-reason="other_brand"]')).toBeTruthy();
  });
});

it('a candidate found without the model says why', () => {
  app.forward([place(1, 1, { 9: 'الزلاق' })]);
  app.setEvidence({ Q1: { via: 'region', no_coords: true, near_en: 'South' } });
  app.pick(0);
  const box = $('.candidate-box').textContent;
  expect(box).toContain('The only place with this name near South');
  expect(box).toContain('No coordinates in Wikidata');
  expect($('.badge-ai-conf')).toBeNull();
});

it.each([[1, 'wikidata=Q1'], [2, 'wikidata=Q1']])('a place already in OSM is offered only the link (status %i)', (status, tags) => {
  app.forward([place(1, status, { 5: 'الزلاق', 12: 'https://a.example' })]);
  app.pick(0);
  expect($('#tags-code').textContent).toBe(tags);
});

it('a place missing in OSM still gets the full tag proposal', () => {
  app.forward([place(1, 0, { 8: '', 9: '' })]);
  app.pick(0);
  expect($('#tags-code').textContent).toContain('name=Place 1');
});
