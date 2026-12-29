import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { loadScript } from './load-script.js';

let localize;
beforeAll(() => {
  localize = loadScript('reverse_reasons.js', ['ReverseReasons']).ReverseReasons.localize;
});

// Every reason sentence in the pipeline source, with its {values} filled in.
const source = ['reverse_matcher', 'osm_gaps', 'brand_links', 'place_links']
  .map((name) => readFileSync(`pipeline/${name}.py`, 'utf8')).join('\n');
const written = [...source.matchAll(/(?:reasons\.append\(|"reasons": \[|reasons = \[)\s*f?"((?:[^"\\]|\\.)*)"/g)]
  .map((m) => m[1].replace(/\{[^{}]*\}/g, '12'));
// "... already points to ..." gets one of two endings from the next source line.
const start = source.indexOf('already points to');
const endings = [...source.slice(start, start + 400).matchAll(/"( \([^"]+\))"/g)].map((m) => m[1]);
const sentences = [
  ...written.filter((s) => !s.includes('already points to')),
  ...endings.map((end) => `Wikidata P402 already points to r12${end}`),
];

describe('ReverseReasons.localize', () => {
  it('finds the pipeline sentences', () => {
    expect(sentences.length).toBeGreaterThan(20);
    expect(endings).toHaveLength(2);
  });

  it('has Arabic for every sentence the pipeline writes', () => {
    const missing = sentences.filter((s) => localize(s, 'ar') === s);
    expect(missing).toEqual([]);
  });

  it('keeps the values', () => {
    expect(localize('Area proximity (1334m)', 'ar')).toContain('1334');
    expect(localize('Strong name match (87% similarity)', 'ar')).toContain('87%');
    expect(localize('Wikidata entity Q1 redirects to Q2', 'ar')).toMatch(/Q1.*Q2/);
    const live = localize('Wikidata P11693 already points to n12,34 (both exist in OSM)', 'ar');
    const stale = localize('Wikidata P10689 already points to w5 (stale element no longer exists in OSM)', 'ar');
    expect(live).toMatch(/P11693.*n12,34/);
    expect(stale).toMatch(/P10689.*w5/);
    // Tag values come from OSM and may hold anything, "$1" included.
    expect(localize("Tag value 'a'b $1' does not match canonical QID pattern", 'ar')).toContain("a'b $1");
  });

  it('returns English, unknown and non-text input unchanged', () => {
    expect(localize('Area proximity (1334m)', 'en')).toBe('Area proximity (1334m)');
    expect(localize('Some new reason', 'ar')).toBe('Some new reason');
    expect(localize(undefined, 'ar')).toBeUndefined();
  });
});
