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
  if (await channels.isVisible()) {
    await expect(tour.getByText('Step 1 of 4')).toBeVisible();
    const channelAvatar = channels.locator('img[alt]').first();
    if (await channelAvatar.count()) {
      await channelAvatar.click();
    } else {
      await channels.getByRole('button').first().click();
    }
    await tour.getByRole('button', { name: 'Next' }).click();
    await expect(page.getByRole('dialog', { name: 'Write your post' })).toBeVisible();
  } else {
    await expect(page.getByRole('dialog', { name: 'Write your post' })).toBeVisible();
    await expect(tour.getByText('Step 1 of 3')).toBeVisible();
  }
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
