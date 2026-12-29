import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { loadApp } from './app-harness.js';

let app;
beforeAll(() => {
  app = loadApp();
  app.setupKeyboardShortcuts();
});

const press = (key, target = window, init = {}) => {
  const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(e);
  return e;
};

beforeEach(() => {
  document.body.innerHTML = `
    <div id="shortcuts-modal" class="modal-overlay" style="display:none"></div>
    <div id="other-modal" class="modal-overlay" style="display:none"><textarea id="modal-text"></textarea></div>
    <button class="basemap-btn active" data-bm="dark"></button>
    <button class="basemap-btn" data-bm="light"></button>
    <button class="basemap-btn" data-bm="streets"></button>
    <button class="basemap-btn" data-bm="topo"></button>
    <button class="basemap-btn" data-bm="satellite"></button>
    <input id="q" />`;
  vi.clearAllMocks();
  app.__app.set({ currentMode: 'forward', selectedItem: null, selectedItemIndex: -1, filteredItems: [], filteredReverseItems: [] });
});

describe('global shortcuts', () => {
  it('? toggles the shortcuts modal', () => {
    press('?');
    expect(document.getElementById('shortcuts-modal').style.display).toBe('flex');
    press('?');
    expect(document.getElementById('shortcuts-modal').style.display).toBe('none');
  });

  it('Escape closes every open modal, also while typing in it', () => {
    const modal = document.getElementById('other-modal');
    modal.style.display = 'flex';
    press('Escape');
    expect(modal.style.display).toBe('none');
    modal.style.display = 'flex';
    document.getElementById('modal-text').focus();
    press('Escape');
    expect(modal.style.display).toBe('none');
  });

  it('nothing reacts behind an open dialog', () => {
    document.getElementById('other-modal').style.display = 'flex';
    press('b');
    press(']');
    press('?');
    expect(globalThis.BatchManager.openModal).not.toHaveBeenCalled();
    expect(globalThis.MapController.switchBasemap).not.toHaveBeenCalled();
    expect(document.getElementById('shortcuts-modal').style.display).toBe('none');
  });

  it('leaves Ctrl and Cmd combinations to the browser, but not AltGr', () => {
    expect(press('b', window, { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(press('b', window, { metaKey: true }).defaultPrevented).toBe(false);
    expect(globalThis.BatchManager.openModal).not.toHaveBeenCalled();
    press(']', window, { ctrlKey: true, altKey: true, modifierAltGraph: true });
    expect(globalThis.MapController.switchBasemap).toHaveBeenCalledOnce();
  });

  it('b opens the batch modal and h the history modal', () => {
    press('b');
    press('H');
    expect(globalThis.BatchManager.openModal).toHaveBeenCalledOnce();
    expect(globalThis.HistoryManager.openModal).toHaveBeenCalledOnce();
  });

  it('] and [ cycle the basemap forwards and backwards', () => {
    press(']');
    expect(globalThis.MapController.switchBasemap).toHaveBeenLastCalledWith('light');
    expect(document.querySelector('.basemap-btn.active').dataset.bm).toBe('light');
    press('[');
    expect(globalThis.MapController.switchBasemap).toHaveBeenLastCalledWith('dark');
    press('[');
    expect(globalThis.MapController.switchBasemap).toHaveBeenLastCalledWith('satellite');
  });

  it('ignores shortcuts while typing in an input', () => {
    document.getElementById('q').focus();
    press('b');
    expect(globalThis.BatchManager.openModal).not.toHaveBeenCalled();
  });

  it('prevents the default browser action for handled keys only', () => {
    expect(press('b').defaultPrevented).toBe(true);
    expect(press('z').defaultPrevented).toBe(false);
  });
});

describe('forward mode item shortcuts', () => {
  const item = [123, 24.5, 46.5, 5, 1, 'ا', 'A', '', 'w9'];

  it('do nothing without a selected item', () => {
    press('j');
    expect(globalThis.MappingTools.josmLoadAndZoom).not.toHaveBeenCalled();
  });

  it('j sends the item to JOSM with its OSM ref', () => {
    app.__app.set({ selectedItem: item });
    press('j');
    expect(globalThis.MappingTools.josmLoadAndZoom).toHaveBeenCalledWith(24.5, 46.5, 'w9');
  });

  it('t pushes wikidata=Q.. via JOSM when a candidate ref exists', () => {
    app.__app.set({ selectedItem: item });
    press('t');
    expect(globalThis.MappingTools.josmAddTags).toHaveBeenCalledWith('w9', 'Q123');
  });

  it('t explains instead of tagging when there is no candidate', () => {
    Notify.clear();
    app.__app.set({ selectedItem: [123, 24.5, 46.5, 5, 0, 'ا', 'A', '', ''] });
    press('t');
    expect(globalThis.MappingTools.josmAddTags).not.toHaveBeenCalled();
    expect(document.querySelectorAll('#toast-region .toast--info')).toHaveLength(1);
  });

  it('i opens the iD editor in a new tab', () => {
    const open = vi.fn();
    vi.stubGlobal('open', open);
    app.__app.set({ selectedItem: item });
    press('i');
    expect(open).toHaveBeenCalledWith('ID:24.5,46.5', '_blank');
  });

  it('l and o and v click their toolbar buttons when present', () => {
    document.body.insertAdjacentHTML(
      'beforeend',
      '<button id="btn-direct-link"></button><button id="btn-overpass-turbo"></button><button id="btn-live-verify"></button>'
    );
    const clicks = [];
    for (const id of ['btn-direct-link', 'btn-overpass-turbo', 'btn-live-verify']) {
      document.getElementById(id).addEventListener('click', () => clicks.push(id));
    }
    app.__app.set({ selectedItem: item });
    press('l');
    press('o');
    press('v');
    expect(clicks).toEqual(['btn-direct-link', 'btn-overpass-turbo', 'btn-live-verify']);
  });
});

// Regression: these used undeclared variables (selectedReverseItem) and threw ReferenceError.
describe('reverse mode item shortcuts', () => {
  const rev = (id, qid) => ({
    osm_type: 'w',
    osm_id: id,
    qid,
    osm: { lat: 21.5, lon: 39.2 },
    wikidata: {},
  });
  const items = [rev(1, 'Q1'), rev(2, 'Q2'), rev(3, 'Q3')];

  beforeEach(() => {
    app.__app.set({ currentMode: 'reverse', filteredReverseItems: items, selectedItem: items[0], selectedItemIndex: 0 });
  });

  it('do nothing, without throwing, when nothing is selected', () => {
    app.__app.set({ selectedItem: null });
    expect(() => press('j')).not.toThrow();
    expect(globalThis.MappingTools.josmLoadAndZoom).not.toHaveBeenCalled();
  });

  it('j loads the OSM element (type+id ref) at its OSM coordinates', () => {
    press('j');
    expect(globalThis.MappingTools.josmLoadAndZoom).toHaveBeenCalledWith(21.5, 39.2, 'w1');
  });

  it('t adds the item QID, not the suggested back-link value, to the OSM element', () => {
    app.__app.set({ selectedItem: { ...items[0], suggested_fix: { target: 'wikidata', property: 'P10689', value: '1' } } });
    press('t');
    expect(globalThis.MappingTools.josmAddTags).toHaveBeenCalledWith('w1', 'Q1');
  });

  it('t does not put the item of a brand into wikidata=*', () => {
    app.__app.set({ selectedItem: { ...items[0], kind: 'brand_tags' } });
    press('t');
    expect(globalThis.MappingTools.josmAddTags).not.toHaveBeenCalled();
  });

  it('j and i pass the element when it has no coordinates', () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => {});
    app.__app.set({ selectedItem: { ...items[0], osm: { lat: 0, lon: 0 } } });
    press('j');
    press('i');
    expect(globalThis.MappingTools.josmLoadAndZoom).toHaveBeenCalledWith(undefined, undefined, 'w1');
    expect(globalThis.MappingTools.getIdEditorUrl).toHaveBeenCalledWith(undefined, undefined, 'w1');
    open.mockRestore();
  });

  it('n and p walk the filtered reverse list and wrap around', () => {
    app.__app.set({ selectedItem: items[0], selectedItemIndex: 0 });
    press('n');
    expect(app.__app.get().selectedItem).toBe(items[1]);
    press('n');
    press('n');
    expect(app.__app.get().selectedItem).toBe(items[0]);
    press('p');
    expect(app.__app.get().selectedItem).toBe(items[2]);
  });

  it('n with nothing selected starts at the first item', () => {
    app.__app.set({ selectedItem: null, selectedItemIndex: -1 });
    press('n');
    expect(app.__app.get().selectedItem).toBe(items[0]);
  });
});

describe('URL hash in reverse mode', () => {
  it('records the selected reverse item QID', () => {
    const replace = vi.spyOn(window.history, 'replaceState').mockImplementation(() => {});
    app.__app.set({ currentMode: 'reverse', selectedItem: { qid: 'Q42' } });
    app.updateUrlHash();
    expect(replace.mock.calls[0][2]).toContain('qid=Q42');
    expect(replace.mock.calls[0][2]).toContain('mode=reverse');
  });
});


describe('Arabic layout shortcuts (physical key code fallback)', () => {
  it('Arabic question mark ؟ toggles the shortcuts modal', () => {
    press('؟');
    expect(document.getElementById('shortcuts-modal').style.display).toBe('flex');
    press('؟');
    expect(document.getElementById('shortcuts-modal').style.display).toBe('none');
  });

  it('Arabic layout B key (لا with code KeyB) opens the batch modal', () => {
    press('لا', window, { code: 'KeyB' });
    expect(globalThis.BatchManager.openModal).toHaveBeenCalledOnce();
  });

  it('Arabic layout H key (ا with code KeyH) opens the history modal', () => {
    press('ا', window, { code: 'KeyH' });
    expect(globalThis.HistoryManager.openModal).toHaveBeenCalledOnce();
  });

  it('Arabic layout J key (ت with code KeyJ) sends selected item to JOSM', () => {
    app.__app.set({ selectedItem: [123, 24.5, 46.5, 5, 1, 'ا', 'A', '', 'w9'] });
    press('ت', window, { code: 'KeyJ' });
    expect(globalThis.MappingTools.josmLoadAndZoom).toHaveBeenCalledWith(24.5, 46.5, 'w9');
  });

  it('Arabic layout physical brackets (BracketRight / BracketLeft) cycle basemap', () => {
    press('د', window, { code: 'BracketRight' });
    expect(globalThis.MapController.switchBasemap).toHaveBeenLastCalledWith('light');
    press('ج', window, { code: 'BracketLeft' });
    expect(globalThis.MapController.switchBasemap).toHaveBeenLastCalledWith('dark');
  });
});

describe('forward "next" skips items that are already linked', () => {
  // [qid, lat, lon, cat, status, ...]: status 2 = linked (nothing to do), 1 = candidate
  const fwd = [
    [1, 24, 46, 1, 1, 'a', 'A', '', 'n1'],
    [2, 24, 46, 1, 2, 'b', 'B', '', 'n2'],
    [3, 24, 46, 1, 2, 'c', 'C', '', 'n3'],
    [4, 24, 46, 1, 1, 'd', 'D', '', 'n4'],
  ];

  it('n jumps over linked items and wraps; p walks back the same way', () => {
    app.__app.set({ currentMode: 'forward', filteredItems: fwd, selectedItem: fwd[0], selectedItemIndex: 0 });
    press('n');
    expect(app.__app.get().selectedItem).toBe(fwd[3]);
    press('n');
    expect(app.__app.get().selectedItem).toBe(fwd[0]);
    press('p');
    expect(app.__app.get().selectedItem).toBe(fwd[3]);
  });

  it('falls back to every item when the filter shows only linked ones', () => {
    const linked = [fwd[1], fwd[2]];
    app.__app.set({ currentMode: 'forward', filteredItems: linked, selectedItem: null, selectedItemIndex: -1 });
    press('n');
    expect(app.__app.get().selectedItem).toBe(linked[0]);
    press('n');
    expect(app.__app.get().selectedItem).toBe(linked[1]);
  });
});
