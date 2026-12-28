import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { loadScript } from './load-script.js';

let BatchManager, WikidataEdit;
beforeAll(() => {
  loadScript('translations.js', ['TRANSLATIONS']);
  BatchManager = loadScript('batch_manager.js', ['BatchManager']).BatchManager;
  loadScript('wikidata_auth.js', ['WikidataAuth']);
  WikidataEdit = loadScript('wikidata_edit.js', ['WikidataEdit']).WikidataEdit;
});

beforeEach(() => {
  localStorage.clear();
  globalThis.currentLang = 'en';
  globalThis.currentCountry = 'sa';
  document.body.innerHTML = '<span class="batch-counter"></span><button id="floating-batch-btn" style="display:none"></button>';
});

const tuple = (qid, ref = 'n1') => [qid, 24.5, 46.5, 5, 1, 'اسم', 'Name', '', ref];

describe('BatchManager staging queue', () => {
  it('stages an item with the candidate reference and country', () => {
    expect(BatchManager.add(tuple(10), 'w77', '', {}, 'ae')).toBe(true);
    const [it] = BatchManager.getStagedItems();
    expect(it).toMatchObject({ qid: 'Q10', osmRef: 'w77', country: 'ae', lat: 24.5, lon: 46.5 });
  });

  it('refuses a duplicate QID', () => {
    BatchManager.add(tuple(10));
    expect(BatchManager.add(tuple(10))).toBe(false);
    expect(BatchManager.count()).toBe(1);
  });

  it('refuses an item without any OSM reference and tells the user', () => {
    loadScript('translations.js', ['TRANSLATIONS', 'i18n']);
    loadScript('notify.js', ['Notify']).Notify.clear();
    expect(BatchManager.add(tuple(11, ''))).toBe(false);
    expect(document.querySelectorAll('#toast-region .toast--info')).toHaveLength(1);
    expect(BatchManager.count()).toBe(0);
  });

  it('isStaged and remove accept QIDs with or without the Q prefix', () => {
    BatchManager.add(tuple(12));
    expect(BatchManager.isStaged('12')).toBe(true);
    expect(BatchManager.isStaged('Q12')).toBe(true);
    BatchManager.remove('12');
    expect(BatchManager.isStaged('Q12')).toBe(false);
  });

  it('updates the badge and floating button as the queue changes', () => {
    BatchManager.add(tuple(13));
    expect(document.querySelector('.batch-counter').innerText).toBe(1);
    expect(document.getElementById('floating-batch-btn').style.display).toBe('flex');
    BatchManager.clear();
    expect(document.getElementById('floating-batch-btn').style.display).toBe('none');
  });

  it('broadcasts osm-batch-updated on every save', () => {
    const listener = vi.fn();
    window.addEventListener('osm-batch-updated', listener);
    BatchManager.add(tuple(14));
    window.removeEventListener('osm-batch-updated', listener);
    expect(listener).toHaveBeenCalledOnce();
  });

  it('survives corrupt JSON in localStorage', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    localStorage.setItem(BatchManager.STORAGE_KEY, '{not json');
    expect(BatchManager.getStagedItems()).toEqual([]);
  });
});

describe('WikidataEdit.addBatchOsmBacklinks', () => {
  let addOne;
  beforeEach(() => {
    vi.useFakeTimers();
    addOne = vi.spyOn(WikidataEdit, 'addOsmBacklink').mockResolvedValue({ success: true });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const makeItems = (n) => Array.from({ length: n }, (_, i) => ({ qid: `Q${i + 1}`, osm_type: 'node', osm_id: i + 1 }));

  it('returns an empty summary without a batch id for no items', async () => {
    expect(await WikidataEdit.addBatchOsmBacklinks([])).toEqual({ total: 0, successful: 0, failed: 0, batchId: null });
  });

  it('processes at most 25 items', async () => {
    const run = WikidataEdit.addBatchOsmBacklinks(makeItems(40));
    await vi.runAllTimersAsync();
    const summary = await run;
    expect(summary.total).toBe(25);
    expect(addOne).toHaveBeenCalledTimes(25);
  });

  it('waits 600 ms between edits and not after the last one', async () => {
    const run = WikidataEdit.addBatchOsmBacklinks(makeItems(3));
    await vi.advanceTimersByTimeAsync(0);
    expect(addOne).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(599);
    expect(addOne).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(addOne).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(600);
    expect(addOne).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
    expect((await run).successful).toBe(3);
  });

  it('shares one EditGroups batch id across the whole run', async () => {
    const run = WikidataEdit.addBatchOsmBacklinks(makeItems(3));
    await vi.runAllTimersAsync();
    const { batchId } = await run;
    expect(batchId).toMatch(/^[0-9a-f]{8}$/);
    expect(addOne.mock.calls.every((c) => c[3] === batchId)).toBe(true);
  });

  it('counts failures and keeps going', async () => {
    addOne.mockRejectedValueOnce(new Error('boom'));
    const run = WikidataEdit.addBatchOsmBacklinks(makeItems(3));
    await vi.runAllTimersAsync();
    expect(await run).toMatchObject({ total: 3, successful: 2, failed: 1 });
  });

  it('reports progress after every item', async () => {
    const onProgress = vi.fn();
    const run = WikidataEdit.addBatchOsmBacklinks(makeItems(2), onProgress);
    await vi.runAllTimersAsync();
    await run;
    expect(onProgress.mock.calls.map((c) => c.slice(0, 4))).toEqual([
      [1, 2, 1, 0],
      [2, 2, 2, 0],
    ]);
  });

  it('stops when cancelBatch() is called', async () => {
    const run = WikidataEdit.addBatchOsmBacklinks(makeItems(5));
    await vi.advanceTimersByTimeAsync(0);
    WikidataEdit.cancelBatch();
    await vi.runAllTimersAsync();
    const summary = await run;
    expect(summary.cancelled).toBe(true);
    expect(addOne).toHaveBeenCalledTimes(1);
  });
});

describe('BatchManager upload', () => {
  const $ = (id) => document.getElementById(id);
  let finish, link;
  const flush = () => Promise.resolve().then(() => Promise.resolve());
  const ok = (it) => ({ item: it, success: true, qid: it.qid, osmRef: it.osmRef, name: it.nameAr });
  const settle = async (toResult = ok) => {
    await flush();
    const list = link.mock.calls.at(-1)[0];
    const results = list.map(toResult);
    const failCount = results.filter((r) => !r.success).length;
    finish({ results, failCount, successCount: list.length - failCount, changesetId: '1', changesetUrl: 'https://x/1' });
  };
  const stage = (n, country = 'ae') => {
    for (let i = 1; i <= n; i++) BatchManager.add(tuple(i, `n${i}`), `n${i}`, '', {}, country);
  };

  beforeEach(() => {
    loadScript('translations.js', ['TRANSLATIONS', 'i18n']);
    loadScript('tools.js', ['escapeHtml', 'icon']);
    loadScript('notify.js', ['Notify']).Notify.clear();
    loadScript('confirm_dialog.js', ['ConfirmDialog']);
    loadScript('osm_oauth.js', ['OsmAuth']);
    globalThis.LiveVerifier = { markVerifiedLocally: vi.fn() };
    globalThis.confirm = vi.fn(() => true);
    document.body.innerHTML = `<div id="batch-modal"><div id="batch-items-list"></div><textarea id="batch-comment-input"></textarea>
      <div id="batch-progress-box"><span id="batch-progress-text"></span></div>
      <button id="btn-batch-clear-all"></button><button id="btn-batch-upload-confirm"></button></div>`;
    vi.spyOn(OsmAuth, 'isLoggedIn').mockReturnValue(true);
    link = vi.spyOn(OsmAuth, 'linkOsmElementsBatch').mockImplementation(() => new Promise((r) => { finish = r; }));
    BatchManager.init();
  });
  afterEach(() => {
    delete window.currentMode;
    delete window.selectedItem;
    delete window.selectItem;
  });

  it('does not start a second upload when the modal is reopened', async () => {
    stage(2);
    BatchManager.openModal();
    const run = BatchManager.executeUpload();
    await flush();
    BatchManager.openModal();
    expect($('btn-batch-upload-confirm').disabled).toBe(true);
    await BatchManager.executeUpload();
    expect(link).toHaveBeenCalledOnce();
    await settle();
    await run;
    expect(BatchManager._uploading).toBe(false);
  });

  it('keeps items staged while the upload ran', async () => {
    stage(2);
    const run = BatchManager.executeUpload();
    BatchManager.add(tuple(99, 'n99'));
    await settle();
    await run;
    expect(BatchManager.getStagedItems().map((it) => it.qid)).toEqual(['Q99']);
  });

  it('uploads at most 25 items and leaves the rest ready for the next run', async () => {
    stage(30);
    BatchManager.openModal();
    expect($('batch-comment-input').value).toContain('Link 25 features');
    const run = BatchManager.executeUpload();
    await flush();
    expect(link.mock.calls[0][0]).toHaveLength(25);
    expect(confirm.mock.calls[0][0]).toContain('next upload: 5');
    await settle();
    await run;
    expect(BatchManager.count()).toBe(5);
    expect($('btn-batch-upload-confirm').disabled).toBe(false);
    expect($('batch-progress-box').style.display).toBe('block');
  });

  it('names the country of the items, not the one on screen', () => {
    stage(2);
    BatchManager.openModal();
    expect($('batch-comment-input').value).toContain('United Arab Emirates');
    BatchManager.add(tuple(50, 'n50'), 'n50', '', {}, 'kw');
    BatchManager.openModal();
    expect($('batch-comment-input').value).toContain('in GCC');
  });

  it('keeps a conflicting item staged and shows why', async () => {
    stage(2);
    const run = BatchManager.executeUpload();
    await settle((it) => (it.qid === 'Q1' ? ok(it)
      : { item: it, success: false, qid: it.qid, code: 'WIKIDATA_CONFLICT', error: 'Already linked to <Q5>' }));
    await run;
    expect(BatchManager.getStagedItems().map((it) => it.qid)).toEqual(['Q2']);
    expect($('batch-progress-box').textContent).toContain('Already linked to <Q5>');
  });

  it('explains an expired session in the active language', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    globalThis.currentLang = 'ar';
    stage(1);
    link.mockRejectedValue(new Error('AUTH_EXPIRED'));
    await BatchManager.executeUpload();
    expect($('batch-progress-text').textContent.trim()).toBe(TRANSLATIONS.ar.tagRepairAuthExpired);
    expect(BatchManager._uploading).toBe(false);
  });

  it('reports a full browser storage instead of claiming the item was staged', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    expect(BatchManager.add(tuple(1))).toBe(false);
    expect(document.querySelectorAll('.toast--error')).toHaveLength(1);
  });

  it('does not open a reverse finding in the forward inspector when clearing', async () => {
    window.selectItem = vi.fn();
    window.selectedItem = { qid: 'Q1' };
    window.currentMode = 'reverse';
    stage(1);
    $('btn-batch-clear-all').click();
    await flush();
    expect(window.selectItem).not.toHaveBeenCalled();
    window.currentMode = 'forward';
    stage(1);
    BatchManager.openModal(); // re-enables the button
    $('btn-batch-clear-all').click();
    await flush();
    expect(window.selectItem).toHaveBeenCalledOnce();
  });
});
