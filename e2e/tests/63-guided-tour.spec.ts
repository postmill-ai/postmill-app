import { test, expect, Page } from '@playwright/test';
import { openComposer } from './lib/composer';

async function clearTourPreferences(page: Page) {
  await page.evaluate(() => {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith('guided_tours_v1:')) localStorage.removeItem(key);
    }
  });
}

test('Create Post tour persists Skip, suppresses every tour, and replays from Help', async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto('/dashboard');
  await clearTourPreferences(page);
  await openComposer(page);

  const tour = page.getByTestId('guided-tour-dialog');
  await expect(tour).toBeVisible({ timeout: 15000 });

  const channels = page.locator('[data-tour="create-post-channels"]');
  await expect(channels).toBeVisible();
  await expect(tour.getByText('Step 1 of 4')).toBeVisible();

  // Follow the step's own call to action: the picker it opens is 360x440 at a
  // higher stacking order, so the step card must move clear of it instead of
  // being painted over. Playwright's click then proves Next stays hit-testable.
  await channels.getByRole('button', { name: 'Edit channels' }).click();
  const picker = page.getByRole('dialog', { name: 'Channels' });
  await expect(picker).toBeVisible();
  const cardBox = await tour.boundingBox();
  const pickerBox = await picker.boundingBox();
  expect(cardBox, 'step card should have a layout box').not.toBeNull();
  expect(pickerBox, 'channel picker should have a layout box').not.toBeNull();
  expect(
    cardBox!.x < pickerBox!.x + pickerBox!.width &&
      cardBox!.x + cardBox!.width > pickerBox!.x &&
      cardBox!.y < pickerBox!.y + pickerBox!.height &&
      cardBox!.y + cardBox!.height > pickerBox!.y,
    'step card should not overlap the opened channel picker'
  ).toBe(false);

  // Pick a channel in the open picker, then advance without pressing Done.
  // Leaving the step must commit the draft and close the picker, otherwise it
  // paints over the step-2 editor and sits outside the step's focus scope.
  const option = picker.getByRole('option').first();
  await option.click();
  await expect(option).toHaveAttribute('aria-selected', 'true');

  await tour.getByRole('button', { name: 'Next' }).click();
  await expect(
    page.getByRole('dialog', { name: 'Write your post' })
  ).toBeVisible();
  await expect(picker).toHaveCount(0);
  await expect(page.getByText(/Post To · 1 channel/)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(tour).toHaveCount(0);

  await page.reload();
  await expect(page.locator('[data-tour="create-post-editor"]')).toBeVisible();
  await expect(page.getByTestId('guided-tour-dialog')).toHaveCount(0);

  await page.locator('[data-tour="account-menu"]').click();
  await page.getByRole('menuitem', { name: "Replay this page's tour" }).click();
  await expect(tour).toBeVisible();
  await tour.getByRole('checkbox', { name: "Don't show tours again" }).click();
  await tour.getByRole('button', { name: 'Skip tour' }).click();

  await page.goto('/posts');
  await expect(page.locator('[data-tour="posts-calendar"]')).toBeVisible();
  await expect(page.getByTestId('guided-tour-dialog')).toHaveCount(0);

  await page.goto('/media/designer');
  await expect(page.getByRole('heading', { name: 'Start a design' })).toBeVisible();
  await expect(page.getByTestId('guided-tour-dialog')).toHaveCount(0);

  await page.goto('/posts/post');
  await expect(page.locator('[data-tour="create-post-editor"]')).toBeVisible();
  await expect(page.getByTestId('guided-tour-dialog')).toHaveCount(0);
  await page.locator('[data-tour="account-menu"]').click();
  await page.getByRole('menuitem', { name: "Replay this page's tour" }).click();
  await expect(tour).toBeVisible();
  await tour.getByRole('button', { name: 'Skip tour' }).click();
  await expect(page.getByTestId('guided-tour-dialog')).toHaveCount(0);
});

test('Create Post tour does not auto-start at 800px', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 1000 });
  await page.goto('/posts/post');
  await clearTourPreferences(page);
  await page.reload();
  await expect(page.locator('[data-tour="create-post-editor"]')).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('guided-tour-dialog')).toHaveCount(0);
  await expect(page.locator('[contenteditable="true"]').first()).toBeVisible();
});
