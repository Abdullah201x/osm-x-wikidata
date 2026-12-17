import { it, expect, vi, afterEach } from 'vitest';
import { loadApp } from './app-harness.js';
import { jsonResponse } from './load-script.js';

const app = loadApp();

afterEach(() => vi.unstubAllGlobals());

it('loads all reverse pages and separates tagged count from issues', async () => {
  app.__app.set({ currentMode: 'reverse' });
  document.body.innerHTML = '<span id="stat-total-val"></span><span id="stat-missing-val"></span>';
  const page = n => jsonResponse({
    page: n, total: 201, counts: { total_tagged: 500 }, counts_by_kind: { missing_backlink: 201 },
    items: Array.from({ length: n === 1 ? 200 : 1 }, () => ({ kind: 'missing_backlink' })),
  });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce({ ok: false })
    .mockResolvedValueOnce(page(1)).mockResolvedValueOnce(page(2)));
  await app.loadCountry('bh');
  expect(window.loadedReverseDataset.items).toHaveLength(201);
  expect(document.querySelector('#stat-total-val').innerText).toBe('500');
  expect(document.querySelector('#stat-missing-val').innerText).toBe('201');
});

it('ignores a delayed country response even if fetch ignores abort', async () => {
  app.__app.set({ currentMode: 'forward' });
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const request = vi.fn().mockReturnValueOnce(pending)
    .mockResolvedValueOnce(jsonResponse({ country: 'BH', items: [] }));
  vi.stubGlobal('fetch', request);
  const first = app.loadCountry('sa');
  await app.loadCountry('bh');
  finish(jsonResponse({ country: 'SA', items: [] }));
  await first;
  expect(request.mock.calls[0][1].signal.aborted).toBe(true);
  expect(window.loadedDataset.country).toBe('BH');
});

it('does not replace reverse summary badges with forward viewport counts', () => {
  app.__app.set({ currentMode: 'reverse' });
  document.body.innerHTML = '<span id="stat-missing-inview">High</span>';
  app.computeViewportStats();
  expect(document.querySelector('#stat-missing-inview').textContent).toBe('High');
});
