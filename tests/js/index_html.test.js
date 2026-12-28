import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { loadScript } from './load-script.js';

let page, T;
beforeAll(() => {
  page = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html');
  T = loadScript('translations.js', ['TRANSLATIONS']).TRANSLATIONS;
});

describe('index.html', () => {
  it('uses only translation keys that exist', () => {
    const missing = [];
    for (const attr of ['data-i18n', 'data-i18n-title', 'data-i18n-aria', 'data-i18n-placeholder']) {
      for (const el of page.querySelectorAll(`[${attr}]`)) {
        const key = el.getAttribute(attr);
        if (!(key in T.ar) || !(key in T.en)) missing.push(key);
      }
    }
    expect(missing).toEqual([]);
  });

  it('has no English-only label in the About contact list', () => {
    const labels = [...page.querySelectorAll('.about-contact-box li > strong:not([data-i18n])')].map((el) => el.textContent);
    expect(labels).toEqual(['OpenStreetMap:']); // a name, the same in both languages
  });

  it('gives every filter and base map button a pressed state that matches its look', () => {
    const buttons = [...page.querySelectorAll('.status-filter-btn, .reverse-filter-btn, .filter-chip, .history-filter-btn, .basemap-btn')];
    expect(buttons.length).toBeGreaterThan(15);
    const wrong = buttons.filter((b) => b.getAttribute('aria-pressed') !== String(b.classList.contains('active')));
    expect(wrong.map((b) => b.outerHTML)).toEqual([]);
  });

  it('never sends OAuth codes, selections or local visits to analytics', () => {
    const { dataset, defer } = page.querySelector('script[data-website-id]');
    expect(defer).toBe(true);
    expect(dataset).toMatchObject({ excludeSearch: 'true', excludeHash: 'true', domains: 'wikidata.saudiosm.org' });
  });

  it('loads reverse_reasons.js before app.js', () => {
    const files = [...page.querySelectorAll('script[src]')].map((s) => s.getAttribute('src').split('?')[0]);
    expect(files.indexOf('js/reverse_reasons.js')).toBeGreaterThan(-1);
    expect(files.indexOf('js/reverse_reasons.js')).toBeLessThan(files.indexOf('js/app.js'));
  });
});
