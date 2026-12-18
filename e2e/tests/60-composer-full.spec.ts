import { test, expect, Page } from '@playwright/test';
import * as fs from 'fs';
import { openSaveOptionsMenu, selectFirstChannel } from './lib/composer';

// Full functional walkthrough of the composer (/posts/post) exercising every surface
// touched by the composer upgrade: controlled channel picker, Start-from Library (drafts/
// templates/signatures), unified media picker (constrained tabs), inline shortlink control,
// Save-as dropup, main-CTA gating, the timezone abbreviation, and the v1.7.0 text-style,
// manual-hashtag, and media-viewer tools.

const SHOTS = 'shots';
const shot = (page: Page, name: string) =>
  page.screenshot({ path: `${SHOTS}/${name}.png` }).catch(() => {});

// Console noise we don't care about (dev-only warnings, 3rd-party, etc.)
const IGNORE = [/preserve-manual-memoization/i, /Download the React DevTools/i, /\[Fast Refresh\]/i];

test.describe('composer — full UI walkthrough', () => {
  test.beforeAll(() => {
    if (!fs.existsSync(SHOTS)) fs.mkdirSync(SHOTS, { recursive: true });
  });

  test('exercises every composer surface', async ({ page }) => {
    const errors: string[] = []; // real JS errors (hard fail)
    const failedResponses: { url: string; status: number }[] = [];
    page.on('console', (m) => {
      // Ignore the generic "Failed to load resource" line — we track real statuses via `response`.
      if (
        m.type() === 'error' &&
        !/Failed to load resource/i.test(m.text()) &&
        !IGNORE.some((re) => re.test(m.text()))
      )
        errors.push(m.text().slice(0, 200));
    });
    page.on('pageerror', (e) => errors.push('PAGEERROR ' + e.message.slice(0, 200)));
    page.on('response', (r) => {
      if (r.status() >= 400) failedResponses.push({ url: r.url(), status: r.status() });
    });

    // ---- Load ----
    await page.goto('/posts/post');
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(2500);
    await shot(page, 'full-01-loaded');

    // ---- CTA gating: "Select a Channel", disabled ----
    const cta = page.getByRole('button', { name: /select a channel/i });
    await expect(cta, 'main CTA shows "Select a Channel" when no channel').toBeVisible();
    await expect(cta, 'main CTA disabled when no channel').toBeDisabled();

    // ---- Timezone abbreviation (not the IANA name) ----
    const bodyText = await page.locator('body').innerText();
    expect(bodyText, 'no raw IANA timezone shown').not.toContain('America/');
    const tzMatch = bodyText.match(/\b([PMCE][SD]T|[A-Z]{2,4}|GMT[+-]?\d+)\b/);
    console.log('timezone token seen near date:', tzMatch?.[0] || '(none matched)');

    // ---- Channel selection: both entry points open the same picker ----
    await page.getByRole('button', { name: 'Edit channels', exact: true }).click();
    const editListbox = page.getByRole('listbox', { name: 'Channels' });
    await expect(editListbox).toBeVisible();
    await shot(page, 'full-02-channel-dropdown');
    const search = page
      .getByRole('dialog', { name: 'Channels', exact: true })
      .getByPlaceholder('Search channels...');
    await search.fill('no-such-channel');
    await expect(page.getByText('No channels found', { exact: true })).toBeVisible();
    await search.fill('');
    await page.keyboard.press('Escape');
    await expect(editListbox).toHaveCount(0);

    await selectFirstChannel(page);
    const selected = true;
    await page.waitForTimeout(1200);
    await shot(page, 'full-03-channel-selected');

    // After selecting, the CTA label should no longer be "Select a Channel"
    if (selected) {
      await expect(
        page.getByRole('button', { name: /select a channel/i }),
        'CTA label flips once a channel is selected'
      ).toHaveCount(0, { timeout: 8000 });
    }

    // ---- Editor typing ----
    const editor = page.locator('.ProseMirror, [contenteditable="true"]').first();
    if (await editor.count()) {
      await editor.click();
      await editor.type('E2E composer walkthrough — https://example.com/some/long/link', { delay: 8 });
    }
    await page.waitForTimeout(1500);
    await shot(page, 'full-04-typed');

    // ---- Platform tabs keep the inherited editor text and inline details visible ----
    const channelTab = page.getByRole('tab').nth(1);
    if (await channelTab.count()) {
      await channelTab.click();
      await expect(editor).toBeVisible();
      await expect(editor).toContainText('E2E composer walkthrough');
      await expect(
        page.getByText('Click this button to exit global editing', { exact: false })
      ).toHaveCount(0);
      const inlineDetails = page.locator('#social-settings section');
      if (await inlineDetails.count()) {
        await expect(inlineDetails.first()).toBeVisible();
      }
      await page.getByRole('tab', { name: 'Global (all channels)' }).click();
    }

    // ---- Inline shortlink control appears once a URL is present (provider or hint) ----
    const shortlinkToggle = page.getByText(/shorten links via/i);
    const shortlinkHint = page.getByText(/connect a short-link provider/i);
    const hasShortlinkUi =
      (await shortlinkToggle.count()) > 0 || (await shortlinkHint.count()) > 0;
    console.log('shortlink control present after URL typed:', hasShortlinkUi);

    // ---- Unified media picker: opens, tabs constrained (no Icons/Stickers) ----
    // The accessible name remains available when the label hides at narrow widths.
    const insertMedia = page.getByRole('button', { name: /insert media/i }).first();
    if (await insertMedia.count()) {
      await insertMedia.click();
      await page.waitForTimeout(1200);
      await shot(page, 'full-05-media-picker');
      await expect(page.getByText('My Files', { exact: false }).first(), 'My Files tab present').toBeVisible();
      await expect(page.getByText('Stock Icons', { exact: false }), 'Icons tab hidden in composer').toHaveCount(0);
      await expect(page.getByText('Stock Stickers', { exact: false }), 'Stickers tab hidden in composer').toHaveCount(0);
      // Close deterministically via the modal's close button (it overlays fixed inset-0).
      await page.locator('[aria-label="Close media selector"]').first().click().catch(() => {});
      await expect(
        page.locator('[role="dialog"][aria-label="Select media"]'),
        'media picker closed'
      ).toHaveCount(0, { timeout: 8000 });
    } else {
      console.log('WARNING: Insert Media button not found');
    }

    // ---- Templates & drafts: 3 tabs, drafts load with real data ----
    const libraryButton = page.getByRole('button', { name: /templates & drafts/i }).first();
    await expect(libraryButton, '"Templates & drafts" trigger present').toBeVisible();
    await libraryButton.click();
    await page.waitForTimeout(1200);
    await shot(page, 'full-06-library');
    await expect(page.getByText('Templates & drafts', { exact: true }).first()).toBeVisible();
    for (const label of ['Drafts', 'Post Templates', 'Signatures']) {
      await expect(page.getByText(label, { exact: true }).first(), `${label} tab present`).toBeVisible();
    }
    // Drafts tab is default — data should be real (no "undefined"/"Invalid Date").
    // Scope to the library dialog: with it open, `[role="dialog"], body` matches both
    // the dialog and <body> (strict-mode violation).
    const libText = await page.getByRole('dialog', { name: 'Templates & drafts' }).innerText();
    expect(libText).not.toContain('Invalid Date');
    // Visit the other two tabs
    for (const label of ['Post Templates', 'Signatures']) {
      await page.getByText(label, { exact: true }).first().click().catch(() => {});
      await page.waitForTimeout(600);
      await shot(page, `full-07-library-${label.replace(/\s+/g, '-').toLowerCase()}`);
    }
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(500);

    // ---- More save options reveals Save as Template ----
    await openSaveOptionsMenu(page);
    await shot(page, 'full-08-save-as');
    await expect(page.getByRole('menuitem', { name: /save as template/i }).first()).toBeVisible();

    // ---- Error budget ----
    console.log('--- JS/page errors ---');
    [...new Set(errors)].slice(0, 12).forEach((e) => console.log('  ', e));
    console.log('--- HTTP >=400 responses ---');
    const uniqFailed = [
      ...new Map(failedResponses.map((f) => [f.url, f])).values(),
    ].map((f) => `${f.status} ${f.url.replace('http://localhost:4200', '').split('?')[0]}`);
    uniqFailed.forEach((f) => console.log('  ', f));

    // Hard fail: any JS/page error.
    expect(errors, `JS errors: ${[...new Set(errors)].join(' | ')}`).toEqual([]);
    // Hard fail: any 5xx, or a 4xx on a composer-critical DATA API.
    // `internal-plugs` 404s by design for providers without plugs (pre-existing, handled
    // gracefully by high.order.provider.tsx) — not a composer regression, so it's excluded.
    const CRITICAL = [
      /\/posts\/list/,
      /should-shortlink/,
      /\/sets(\b|\/|\?)/,
      /\/signatures(\b|\/|\?)/,
      /\/integrations\/list/,
    ];
    const critical = failedResponses.filter(
      (f) =>
        !/internal-plugs/.test(f.url) &&
        (f.status >= 500 || CRITICAL.some((re) => re.test(f.url)))
    );
    expect(
      critical,
      `composer-critical failed responses: ${critical.map((c) => c.status + ' ' + c.url).join(' | ')}`
    ).toEqual([]);
  });

  test('applies text styles and inserts manual hashtags from the toolbar', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));

    await page.goto('/posts/post');
    await selectFirstChannel(page);

    const editor = page.locator('[data-composer-content] [contenteditable="true"]').first();
    await editor.fill('Styled launch copy');

    // v1.7.0 hashtag toolbar tools (KAN-80): manual tags append without AI.
    await page.getByRole('button', { name: 'Hashtags', exact: true }).click();
    const hashtags = page.getByRole('dialog', { name: 'Hashtags', exact: true });
    await expect(hashtags).toBeVisible();
    await hashtags
      .getByRole('region', { name: 'Manual hashtags', exact: true })
      .getByRole('textbox')
      .fill('#launch #v170');
    await hashtags.getByRole('button', { name: 'Add to post', exact: true }).click();
    await expect(hashtags).toHaveCount(0);
    await expect(editor).toContainText('Styled launch copy #launch #v170');

    // v1.7.0 text style picker (KAN-75): native marks toggle on the selection.
    await editor.click();
    await page.keyboard.press('Control+A');
    const trigger = page.getByRole('button', { name: 'Text style', exact: true });
    await trigger.click();
    const textStyles = page.getByRole('menu', { name: 'Text style', exact: true });
    await expect(textStyles).toBeVisible();
    const bold = textStyles.getByRole('menuitem', { name: 'Bold', exact: true });
    const normal = textStyles.getByRole('menuitem', {
      name: 'Normal text',
      exact: true,
    });
    await expect(normal).toHaveAttribute('aria-pressed', 'true');
    await bold.click();
    await expect(bold).toHaveAttribute('aria-pressed', 'true');
    await expect(editor.locator('strong, b')).toContainText('Styled launch copy');
    await normal.click();
    await expect(normal).toHaveAttribute('aria-pressed', 'true');
    await expect(editor.locator('strong, b')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(textStyles).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test('opens the composer media viewer and navigates photos', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));

    await page.goto('/posts/post');
    await selectFirstChannel(page);

    await page.getByRole('button', { name: /insert media/i }).first().click();
    const mediaDialog = page.getByRole('dialog', { name: /select media|insert media/i });
    const stamp = Date.now();
    const names = [
      `kan364-viewer-${stamp}-a.png`,
      `kan364-viewer-${stamp}-b.png`,
    ];
    await mediaDialog.locator('input[type="file"]').first().setInputFiles(
      names.map((name) => ({
        name,
        mimeType: 'image/png',
        buffer: fs.readFileSync('fixtures/transparent-2x2.png'),
      }))
    );
    for (const name of names) {
      await mediaDialog.getByRole('button', { name: new RegExp(name) }).first().click();
    }
    await mediaDialog.getByRole('button', { name: 'Add 2 to post', exact: true }).click();

    const tiles = page.locator('[data-composer-media-list] [data-composer-media-view]');
    await expect(tiles).toHaveCount(2);
    await tiles.first().click();
    const viewer = page.getByRole('dialog', { name: 'Media viewer', exact: true });
    await expect(viewer).toBeVisible();
    await expect(viewer.getByText('Photo 1 of 2', { exact: true })).toBeVisible();

    await viewer.getByRole('button', { name: 'Next photo', exact: true }).click();
    await expect(viewer.getByText('Photo 2 of 2', { exact: true })).toBeVisible();
    await expect(
      viewer.getByRole('button', { name: 'Next photo', exact: true })
    ).toHaveCount(0);
    await viewer.getByRole('button', { name: 'Previous photo', exact: true }).click();
    await expect(viewer.getByText('Photo 1 of 2', { exact: true })).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);
    await expect(tiles.first()).toBeFocused();
    expect(errors).toEqual([]);
  });

  test('platform-first tiles share a safe channel picker', async ({ page }) => {
    const errors: string[] = [];
    let platformName = '';
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route(/\/integrations\/list(?:\?.*)?$/, async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      const source = body.integrations[0];
      platformName = source.providerName?.trim() || source.identifier;
      const integrations = Array.from({ length: 6 }, (_, index) => ({
        ...source,
        id: `browser-channel-${index}`,
        internalId: `browser-channel-${index}`,
        name: index === 0 ? "Ben & Jerry's" : `A very long channel account name ${index}`,
      }));
      await route.fulfill({ response, json: { integrations } });
    });

    await page.goto('/posts/post');
    await page.getByRole('button', { name: 'Edit channels', exact: true }).click();
    const listbox = page.getByRole('listbox', { name: 'Channels' });
    const specialOption = listbox.getByRole('option').filter({ hasText: "Ben & Jerry's" });
    await specialOption.click();
    await expect(specialOption).toHaveAttribute('aria-selected', 'true');
    await page.getByRole('button', { name: 'Done', exact: true }).click();

    const tablist = page.getByRole('tablist', { name: 'Post channels' });
    const specialTab = tablist.getByRole('tab', { name: / · Ben & Jerry's/ });
    await expect(specialTab).toBeVisible();
    await expect
      .poll(() => page.locator('#social-content').evaluate((element) => element.scrollTop))
      .toBe(0);
    await expect(specialTab.getByRole('img', { name: platformName })).toHaveCSS('width', '30px');
    await expect(specialTab.getByRole('img', { name: "Ben & Jerry's" })).toHaveCSS('width', '20px');
    await shot(page, 'channel-tiles-desktop');

    await specialTab.hover();
    const tileRemove = specialTab.locator('..').getByRole('button', {
      name: 'Remove from this post',
    });
    await tileRemove.click();
    let dialog = page.getByRole('dialog', { name: `Remove ${platformName} from this post?` });
    await expect(dialog).toContainText(
      `This post won't go to ${platformName} (Ben & Jerry's).`,
    );
    await expect(dialog).not.toContainText('&amp;');
    await expect(dialog).not.toContainText('&#39;');
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(specialTab).toBeVisible();

    await specialTab.hover();
    await tileRemove.click();
    dialog = page.getByRole('dialog', { name: `Remove ${platformName} from this post?` });
    await dialog.getByRole('button', { name: 'Remove from post', exact: true }).click();
    await expect(specialTab).toHaveCount(0);

    await selectFirstChannel(page, platformName);
    await page.getByRole('button', { name: 'Edit channels', exact: true }).click();
    await specialOption.click();
    dialog = page.getByRole('dialog', { name: `Remove ${platformName} from this post?` });
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(listbox).toBeVisible();
    await expect(specialOption).toHaveAttribute('aria-selected', 'true');

    await specialOption.click();
    dialog = page.getByRole('dialog', { name: `Remove ${platformName} from this post?` });
    await dialog.getByRole('button', { name: 'Remove from post', exact: true }).click();
    await expect(specialOption).toHaveAttribute('aria-selected', 'false');
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(listbox).toHaveCount(0);
    await page.getByRole('button', { name: 'Edit channels', exact: true }).click();
    await expect(specialOption).toHaveAttribute('aria-selected', 'false');
    await expect(specialOption).toBeVisible();
    await expect(page.getByText('Post To · 0 channels', { exact: true })).toBeVisible();

    for (let index = 0; index < 4; index += 1) {
      await listbox.getByRole('option').nth(index).click();
    }
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    const moreChannels = page
      .getByRole('button', { name: 'More channels', exact: true })
      .first();
    await expect(moreChannels).toBeVisible();
    await moreChannels.click();
    await expect(page.getByRole('menu')).toBeVisible();
    await shot(page, 'channel-tiles-mobile-overflow');
    expect(errors).toEqual([]);
  });

  test('validates mounted defaults and keeps the picker open above a dismissed confirmation', async ({ page }) => {
    const errors: string[] = [];
    let teamRequests = 0;
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route(/\/integrations\/list(?:\?.*)?$/, async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      const tiktok = body.integrations.find(
        (integration: any) => integration.identifier === 'tiktok',
      );
      const integrations = [
        {
          ...tiktok,
          disabled: false,
          id: 'browser-tiktok',
          internalId: 'browser-tiktok',
          name: 'Video account',
        },
        {
          ...tiktok,
          disabled: false,
          id: 'browser-dribbble',
          internalId: 'browser-dribbble',
          identifier: 'dribbble',
          providerName: 'Dribbble',
          name: 'Design account',
        },
      ];
      await route.fulfill({ response, json: { integrations } });
    });
    await page.route(/\/integrations\/function(?:\?.*)?$/, async (route) => {
      const data = route.request().postDataJSON();
      if (data.name === 'teams' && data.id === 'browser-dribbble') {
        teamRequests += 1;
        await route.fulfill({ json: [] });
        return;
      }
      await route.fallback();
    });

    await page.goto('/posts/post');
    await page.getByRole('button', { name: 'Edit channels', exact: true }).click();
    const listbox = page.getByRole('listbox', { name: 'Channels' });
    await listbox
      .getByRole('option')
      .filter({ hasText: 'Video account' })
      .click();
    await listbox
      .getByRole('option')
      .filter({ hasText: 'Design account' })
      .click();
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await expect.poll(() => teamRequests).toBeGreaterThan(0);

    const tiktokSettings = page.locator(
      '#social-settings section[data-id="browser-tiktok"]',
    );
    const dribbbleSettings = page.locator(
      '#social-settings section[data-id="browser-dribbble"]',
    );
    await expect(tiktokSettings).toBeAttached();
    await expect(tiktokSettings).toBeHidden();
    await expect(
      tiktokSettings.getByRole('checkbox', {
        name: 'Comments',
        exact: true,
        includeHidden: true,
      }),
    ).toBeChecked();
    await expect(
      page.locator('[data-validation-indicator="browser-tiktok"]'),
    ).toHaveCount(0);
    await expect(
      page.locator('[data-validation-indicator="browser-dribbble"]'),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Dribbble needs 1 detail', exact: true }),
    ).toBeVisible();

    await page
      .getByRole('button', { name: 'Dribbble needs 1 detail', exact: true })
      .click();
    await expect(dribbbleSettings).toBeVisible();
    await expect(tiktokSettings).toBeHidden();
    await dribbbleSettings.getByRole('textbox', { name: 'Title' }).fill('A shot title');
    await expect(
      page.locator('[data-validation-indicator="browser-dribbble"]'),
    ).toHaveCount(0);
    await page.getByRole('tab', { name: 'Global (all channels)' }).click();
    await expect(dribbbleSettings).toBeHidden();
    await expect(
      page.getByRole('heading', { name: 'Channels needing details' }),
    ).toHaveCount(0);

    await page.getByRole('button', { name: 'Edit channels', exact: true }).click();
    const dribbbleOption = listbox
      .getByRole('option')
      .filter({ hasText: 'Design account' });
    await dribbbleOption.click();
    const confirmation = page.getByRole('dialog', {
      name: 'Remove Dribbble from this post?',
    });
    await expect(confirmation).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(confirmation).toHaveCount(0);
    await expect(listbox).toBeVisible();
    await expect(dribbbleOption).toHaveAttribute('aria-selected', 'true');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(
      page.getByRole('tab', { name: 'Dribbble · Design account', exact: true }),
    ).toBeVisible();
    expect(errors).toEqual([]);
  });

  test('fits six caption lines, media, and twelve channels at 1366x768', async ({ page }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    await page.route(/\/integrations\/list(?:\?.*)?$/, async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      const source = body.integrations.find(
        (integration: any) => integration.identifier === 'x',
      ) || body.integrations[0];
      const integrations = Array.from({ length: 12 }, (_, index) => ({
        ...source,
        id: `laptop-channel-${index}`,
        internalId: `laptop-channel-${index}`,
        identifier: 'x',
        providerName: 'X',
        name: `Channel ${index}`,
      }));
      await route.fulfill({ response, json: { integrations } });
    });

    await page.goto('/posts/post');
    await page.getByRole('button', { name: 'Edit channels', exact: true }).click();
    await page.getByRole('button', { name: 'Select all', exact: true }).click();
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(page.getByText('Post To · 12 channels', { exact: true })).toBeVisible();

    const editor = page.locator('[data-composer-content] [contenteditable="true"]').first();
    await editor.fill('Line one\nLine two\nLine three\nLine four\nLine five\nLine six');
    await expect(editor).toContainText('Line six');

    await page.getByRole('button', { name: /insert media/i }).first().click();
    const mediaDialog = page.getByRole('dialog', { name: /select media|insert media/i });
    await mediaDialog.locator('input[type="file"]').first().setInputFiles(
      'fixtures/transparent-2x2.png',
    );
    await mediaDialog
      .getByRole('button', { name: /transparent-2x2\.png/ })
      .first()
      .click();
    await mediaDialog.getByRole('button', { name: 'Add 1 to post', exact: true }).click();
    const mediaList = page.locator('[data-composer-media-list]').first();
    await expect(mediaList.locator('[data-composer-media-remove]')).toBeVisible();

    const scroller = page.locator('#social-content');
    const dimensions = await scroller.evaluate((element) => ({
      clientHeight: element.clientHeight,
      scrollHeight: element.scrollHeight,
      top: element.getBoundingClientRect().top,
      bottom: element.getBoundingClientRect().bottom,
    }));
    console.log('KAN-84 page at 1366x768', dimensions);
    expect(dimensions.scrollHeight).toBeLessThanOrEqual(dimensions.clientHeight + 1);
    const mediaBottom = await mediaList.evaluate((element) =>
      Math.round(element.getBoundingClientRect().bottom),
    );
    expect(mediaBottom).toBeLessThanOrEqual(Math.round(dimensions.bottom));

    const schedule = page.getByRole('button', { name: 'Schedule post', exact: true });
    await expect(schedule).toBeVisible();
    expect((await schedule.boundingBox())!.y).toBeLessThan(768);
    const footer = page.locator('[data-composer-footer]');
    const footerMetrics = await footer.evaluate((element) => ({
      height: element.getBoundingClientRect().height,
      childTops: Array.from(element.children).map((child) =>
        Math.round(child.getBoundingClientRect().top),
      ),
    }));
    expect(footerMetrics.height).toBeLessThanOrEqual(80);
    expect(new Set(footerMetrics.childTops).size).toBe(1);
    await expect(page.getByRole('button', { name: 'More', exact: true })).toBeVisible();

    const preview = page.getByText('Post Preview', { exact: true });
    const previewTop = (await preview.boundingBox())!.y;
    await scroller.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    expect((await preview.boundingBox())!.y).toBe(previewTop);
    await expect(schedule).toBeVisible();
    await scroller.evaluate((element) => {
      element.scrollTop = 0;
    });

    // The overflow kebab is a sibling of the tablist track, not a child, so
    // scope to the parent; this keeps the character-counter "More channels"
    // control out of the match.
    const moreChannels = page
      .getByRole('tablist', { name: 'Post channels' })
      .locator('..')
      .getByRole('button', { name: 'More channels', exact: true });
    await expect(moreChannels).toHaveCount(1);
    await moreChannels.click();
    const channelMenu = page.getByRole('menu');
    await expect(channelMenu.getByRole('menuitem')).toHaveCount(6);
    await channelMenu.getByRole('menuitem', { name: 'X · Channel 11', exact: true }).click();
    const activeTab = page.getByRole('tab', { name: 'X · Channel 11', exact: true });
    await expect(activeTab).toBeVisible();
    await expect(activeTab).toHaveAttribute('aria-selected', 'true');
    await shot(page, 'laptop-1366-composer');

    await page.setViewportSize({ width: 1280, height: 720 });
    await expect(schedule).toBeVisible();
    await expect(page.getByRole('button', { name: 'More', exact: true })).toBeVisible();
    expect((await footer.boundingBox())!.height).toBeLessThanOrEqual(80);
    console.log(
      'KAN-84 page at 1280x720',
      await scroller.evaluate((element) => ({
        clientHeight: element.clientHeight,
        scrollHeight: element.scrollHeight,
      })),
    );
  });

  test('folds the Before you post checklist on a laptop viewport', async ({ page }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    await page.route(/\/posts\/preflight(?:\?.*)?$/, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          passed: true,
          blocking: [],
          results: [
            {
              integrationId: 'laptop-preflight',
              identifier: 'x',
              name: 'X',
              platform: 'X',
              valid: true,
              warnings: ['Check links'],
              blocks: [],
              findings: [
                {
                  code: 'links_present',
                  severity: 'check',
                  integrationId: 'laptop-preflight',
                  providerIdentifier: 'x',
                  params: { platform: 'X' },
                },
              ],
            },
          ],
        }),
      })
    );

    await page.goto('/posts/post');
    await selectFirstChannel(page);

    const editor = page.locator('[data-composer-content] [contenteditable="true"]').first();
    await editor.fill('A post with a link https://example.com');
    const panel = page.getByRole('region', { name: 'Before you post' });
    await expect(panel).toBeVisible({ timeout: 15000 });

    // Short laptop height starts folded to the one-line summary so the editor
    // keeps its caption room; the finding body only appears after Show.
    const show = panel.getByRole('button', { name: 'Show', exact: true });
    await expect(show).toBeVisible();
    await expect(
      panel.getByRole('button', { name: 'Hide', exact: true })
    ).toHaveCount(0);
    await expect(
      panel.getByText('Check that the links in your post are safe and work')
    ).toHaveCount(0);

    await show.click();
    await expect(
      panel.getByRole('button', { name: 'Hide', exact: true })
    ).toBeVisible();
    await expect(
      panel.getByText('Check that the links in your post are safe and work')
    ).toBeVisible();

    await panel.getByRole('button', { name: 'Hide', exact: true }).click();
    await expect(show).toBeVisible();
    await shot(page, 'laptop-1366-preflight-folded');
  });

  test('keeps the modal composer usable at both laptop heights', async ({ page }) => {
    await page.goto('/campaigns');
    await page.waitForLoadState('networkidle');
    await page.locator('a[href^="/campaigns/"]').first().click();
    await page.waitForLoadState('networkidle');
    await page.getByRole('button', { name: /new post/i }).click();

    for (const viewport of [{ width: 1366, height: 768 }, { width: 1280, height: 720 }]) {
      await page.setViewportSize(viewport);
      const scroller = page.locator('#social-content');
      await expect(scroller).toBeVisible();
      await expect(page.getByRole('button', { name: 'Select a Channel', exact: true })).toBeVisible();
      expect((await page.locator('[data-composer-footer]').boundingBox())!.height).toBeLessThanOrEqual(80);
      console.log(
        `KAN-84 modal at ${viewport.width}x${viewport.height}`,
        await scroller.evaluate((element) => ({
          clientHeight: element.clientHeight,
          scrollHeight: element.scrollHeight,
        })),
      );
    }
  });
});
