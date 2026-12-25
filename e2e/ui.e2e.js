import { test, expect } from '@playwright/test';
import { guardPage, openApp, expectNoHorizontalOverflow } from './helpers.js';

const MODES = ['forward', 'reverse'];
const LANGS = [
  { lang: 'ar', dir: 'rtl' },
  { lang: 'en', dir: 'ltr' },
];

// [opener, modal, closer]
const MODALS = [
  ['#btn-about-modal', '#about-modal', '#btn-close-about'],
  ['#btn-shortcuts-modal', '#shortcuts-modal', '#btn-close-shortcuts'],
  ['#btn-header-batch', '#batch-modal', '#btn-close-batch-modal'],
  ['#btn-header-history', '#history-page-modal', '#btn-close-history-modal'],
];

for (const mode of MODES) {
  for (const { lang, dir } of LANGS) {
    test.describe(`${mode} mode, ${lang}`, () => {
      test('loads cleanly: no page errors, CSP violations or failed same-origin requests', async ({ page, baseURL }) => {
        const guard = await guardPage(page, baseURL);
        await openApp(page, { lang, mode });
        await page.waitForLoadState('networkidle');

        expect(guard.seen.pageErrors).toEqual([]);
        expect(await guard.collectCsp()).toEqual([]);
        expect(guard.seen.failedSameOrigin).toEqual([]);
      });

      test('sets <html lang> and dir, and translates the chrome', async ({ page, baseURL }) => {
        await guardPage(page, baseURL);
        await openApp(page, { lang, mode });

        await expect(page.locator('html')).toHaveAttribute('lang', lang);
        await expect(page.locator('html')).toHaveAttribute('dir', dir);
        const heading = await page.locator('h1').first().innerText();
        expect(/[؀-ۿ]/.test(heading)).toBe(lang === 'ar');
      });

      test('has no horizontal overflow', async ({ page, baseURL }) => {
        await guardPage(page, baseURL);
        await openApp(page, { lang, mode });
        await expectNoHorizontalOverflow(page);
      });

      test('renders map markers for the dataset', async ({ page, baseURL }) => {
        await guardPage(page, baseURL);
        await openApp(page, { lang, mode });
        await expect(page.locator('.leaflet-marker-icon, .leaflet-overlay-pane path').first()).toBeAttached();
      });

      test('opens and closes every modal', async ({ page, baseURL }) => {
        const guard = await guardPage(page, baseURL);
        await openApp(page, { lang, mode });

        const phone = test.info().project.name === 'mobile';
        for (const [opener, modal, closer] of MODALS) {
          // Small screens are read-only: the batch queue is a desktop editing tool.
          if (phone && opener === '#btn-header-batch') {
            await expect(page.locator(opener)).toBeHidden();
            continue;
          }
          await page.locator(opener).click();
          await expect(page.locator(modal)).toBeVisible();
          await page.locator(closer).click();
          await expect(page.locator(modal)).toBeHidden();
        }
        expect(guard.seen.pageErrors).toEqual([]);
        expect(await guard.collectCsp()).toEqual([]);
      });
    });
  }
}

test.describe('interactions', () => {
  test('the language button flips lang/dir and persists the choice', async ({ page, baseURL }) => {
    await guardPage(page, baseURL);
    await openApp(page, { lang: 'ar' });

    await page.locator('#btn-toggle-lang').click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
    expect(await page.evaluate(() => localStorage.getItem('osm_wd_lang'))).toBe('en');
  });

  test('switching to reverse mode loads the reverse dataset and updates the hash', async ({ page, baseURL }) => {
    const guard = await guardPage(page, baseURL);
    await openApp(page, { lang: 'en' });

    await page.locator('#btn-mode-reverse').click();
    await expect(page.locator('#btn-mode-reverse')).toHaveClass(/active/);
    await expect(page).toHaveURL(/mode=reverse/);
    await expect(page.locator('#visible-count')).toHaveText(/[1-9]/);
    expect(guard.seen.pageErrors).toEqual([]);
  });

  // Regression: parseUrlHash() set the mode first, so switchMode() was a no-op and the page
  // stayed on the forward UI with no reverse data.
  test('a #mode=reverse deep link activates the reverse panel and button', async ({ page, baseURL }) => {
    await guardPage(page, baseURL);
    await openApp(page, { lang: 'en', mode: 'reverse', country: 'bh' });

    await expect(page.locator('#btn-mode-reverse')).toHaveClass(/active/);
    await expect(page.locator('#btn-mode-forward')).not.toHaveClass(/active/);
    await expect(page.locator('#reverse-controls-panel')).toBeVisible();
    await expect(page.locator('#forward-controls-panel')).toBeHidden();
    await expect(page.locator('#country-select')).toHaveValue('bh');
  });

  test('the place panel opens on a selection and closes with its button', async ({ page, baseURL }) => {
    await guardPage(page, baseURL);
    await openApp(page, { lang: 'en' });
    await expect(page.locator('#inspector-drawer')).toBeHidden();

    await page.locator('#btn-review-next').click();
    await expect(page.locator('#inspector-drawer')).toBeVisible();
    await expect(page.locator('#inspector-content .link-pair .sign-shield')).toHaveCount(2);
    await expect(page).toHaveURL(/Q\d+/);

    await page.locator('#btn-close-inspector').click();
    await expect(page.locator('#inspector-drawer')).toBeHidden();
    await expect(page).not.toHaveURL(/Q\d+/);
  });

  test('the Arabic articles list opens a place with its English article and a translate link', async ({ page, baseURL }) => {
    const guard = await guardPage(page, baseURL);
    await openApp(page, { lang: 'en' });
    await page.locator('#ar-worklist > summary').click();
    const rows = page.locator('#ar-worklist-items button');
    await expect(rows.first()).toBeVisible();
    await expectNoHorizontalOverflow(page);

    await rows.first().click();
    const links = page.locator('#inspector-content .btn-wiki');
    await expect(links).toHaveCount(2);
    await expect(links.first()).toHaveAttribute('href', /^https:\/\/en\.wikipedia\.org\/wiki\/./);
    await expect(links.last()).toHaveAttribute('href', /ContentTranslation\?from=en&to=ar&page=./);
    expect(guard.seen.pageErrors).toEqual([]);
    expect(await guard.collectCsp()).toEqual([]);
  });

  // Regression: switching language passed the reverse item to the forward panel, which threw.
  test('switching language keeps the selected Reverse QA item open', async ({ page, baseURL }) => {
    test.skip(test.info().project.name === 'mobile', 'the place panel covers the language button on phones');
    const guard = await guardPage(page, baseURL);
    await openApp(page, { lang: 'en', mode: 'reverse' });
    await page.locator('#btn-review-next').click();
    const shields = page.locator('#inspector-content .link-pair .sign-shield');
    const before = await shields.allInnerTexts();

    await page.locator('#btn-toggle-lang').click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'ar');
    expect(await shields.allInnerTexts()).toEqual(before);
    expect(guard.seen.pageErrors).toEqual([]);
  });

  test('a link that filters Reverse QA highlights that row of the key', async ({ page, baseURL }) => {
    await guardPage(page, baseURL);
    await openApp(page, { lang: 'en', mode: 'reverse', hash: '&kind=broken_osm_tag' });
    await expect(page.locator('.reverse-filter-btn.active')).toHaveAttribute('data-kind', 'broken_osm_tag');
  });

  test('Escape and ? shortcuts work from the keyboard', async ({ page, baseURL }) => {
    await guardPage(page, baseURL);
    await openApp(page, { lang: 'en' });

    await page.keyboard.press('?');
    await expect(page.locator('#shortcuts-modal')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('#shortcuts-modal')).toBeHidden();
  });

  // Regression: every overlay has the same z-index, so B opened the batch queue behind the
  // history and moved the focus into the hidden dialog.
  test('a shortcut does not open a second dialog behind the open one', async ({ page, baseURL }) => {
    await guardPage(page, baseURL);
    await openApp(page, { lang: 'en' });
    await page.keyboard.press('h');
    await expect(page.locator('#btn-close-history-modal')).toBeFocused();

    await page.keyboard.press('b');
    await expect(page.locator('#batch-modal')).toBeHidden();
    await expect(page.locator('#history-page-modal')).toBeVisible();
    await expect(page.locator('#btn-close-history-modal')).toBeFocused();
  });

  test('Escape closes a dialog while a text field has the focus', async ({ page, baseURL }) => {
    await guardPage(page, baseURL);
    await openApp(page, { lang: 'en' });

    await page.keyboard.press('h');
    await page.locator('#history-search-input').focus();
    await page.keyboard.press('Escape');
    await expect(page.locator('#history-page-modal')).toBeHidden();

    // The note dialog opens with the focus in its text field.
    await page.locator('#btn-review-next').click();
    await page.locator('#btn-add-note').click();
    await expect(page.locator('#note-text-input')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.locator('#note-modal')).toBeHidden();
  });

  // Regression: the progress table widened the whole dialog and cut off its text. The page
  // itself does not overflow, so measure the open card.
  for (const { lang } of LANGS) {
    test(`the About dialog fits a 360px screen, ${lang}`, async ({ page, baseURL }) => {
      await page.setViewportSize({ width: 360, height: 740 });
      await guardPage(page, baseURL);
      await openApp(page, { lang });
      await page.locator('#btn-about-modal').click();
      await expect(page.locator('#about-progress .progress-table')).toBeVisible();
      const overflow = await page.locator('.about-modal-card').evaluate((el) => el.scrollWidth - el.clientWidth);
      expect(overflow).toBeLessThanOrEqual(1);
    });
  }

  test('every GCC country dataset loads', async ({ page, baseURL }) => {
    const guard = await guardPage(page, baseURL);
    await openApp(page, { lang: 'en' });

    for (const cc of ['ae', 'kw', 'qa', 'om', 'bh', 'sa']) {
      // Wait for the download: the app cancels it when the country changes again.
      const loaded = page.waitForEvent('requestfinished', (r) => r.url().includes(`/data/${cc}_linkable.json`));
      await page.locator('#country-select').selectOption(cc);
      await loaded;
      await expect(page).toHaveURL(new RegExp(`country=${cc}`));
      await expect(page.locator('#visible-count')).toHaveText(/[1-9]/);
    }
    expect(guard.seen.pageErrors).toEqual([]);
    expect(guard.seen.failedSameOrigin).toEqual([]);
  });
});
