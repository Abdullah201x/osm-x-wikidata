import { test, expect } from '@playwright/test';
import { guardPage, openApp } from './helpers.js';

test('a mapper marks a suggestion as wrong and can undo it', async ({ page, baseURL }) => {
  const guard = await guardPage(page, baseURL);
  await page.addInitScript(() => localStorage.setItem('osm_access_token', 'TOK'));
  await page.route('**/api/v1/me', (route) => route.fulfill({ json: { uid: 1, display_name: 'M', can_import: false } }));
  const reports = [];
  await page.route('**/api/v1/feedback', (route) => {
    reports.push(route.request().postDataJSON());
    return route.fulfill({ json: { status: 'saved' } });
  });

  await openApp(page, { lang: 'en', mode: 'reverse' });
  const count = page.locator('#visible-count');
  const before = await count.innerText();
  await page.locator('#btn-review-next').click();

  const panel = page.locator('.wrong-panel');
  await expect(panel.locator('.btn').first()).toBeHidden();
  await panel.locator('summary').click();
  await panel.getByRole('button', { name: 'Another reason' }).click();
  await expect(count).not.toHaveText(before);

  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(count).toHaveText(before);
  await expect(panel).toBeVisible();
  expect(reports.map((r) => [r.reason, r.withdraw])).toEqual([['other', false], ['other', true]]);
  expect(await guard.collectCsp()).toEqual([]);
  expect(guard.seen.pageErrors).toEqual([]);
});
