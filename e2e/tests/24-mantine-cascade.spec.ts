import { expect, test, type Page } from '@playwright/test';

test.beforeEach(({ project }) => {
  test.skip(project.name !== 'admin', 'Requires the admin create menu');
});

const openDashboard = async (page: Page) => {
  await page.goto('/dashboard', {
    timeout: 60_000,
    waitUntil: 'domcontentloaded',
  });
  await expect(page.getByRole('button', { name: 'Create new' })).toBeVisible({
    timeout: 30_000,
  });
};

test('Tailwind font utilities override the Mantine reset on buttons', async ({
  page,
}) => {
  await openDashboard(page);

  const computed = await page.evaluate(() => {
    const probe = document.createElement('button');
    probe.type = 'button';
    probe.className = 'text-sm font-semibold';
    probe.textContent = 'Mantine cascade probe';
    document.body.appendChild(probe);
    const { fontSize, fontWeight } = getComputedStyle(probe);
    probe.remove();
    return { fontSize, fontWeight };
  });

  expect(computed).toEqual({ fontSize: '14px', fontWeight: '600' });
});

test('create menu labels have the same computed size for links and buttons', async ({
  page,
}) => {
  await openDashboard(page);
  await page.getByRole('button', { name: 'Create new' }).click();

  const items = page.getByRole('menu').getByRole('menuitem');
  await expect(items).toHaveCount(5);
  const fontSizes = await items.evaluateAll((elements) =>
    elements.map((element) => {
      const label = element.querySelector('span') || element;
      return getComputedStyle(label).fontSize;
    })
  );

  expect(fontSizes).toEqual(Array(5).fill('13px'));
});

test('narrow navigation labels have equal computed size and weight', async ({
  page,
}) => {
  await page.setViewportSize({ width: 800, height: 900 });
  await openDashboard(page);

  const navigation = page.getByRole('navigation', {
    name: 'Primary',
    exact: true,
  });
  await expect(navigation.getByRole('button', { name: 'More' })).toBeVisible();
  const labels = navigation.locator(':scope > div > a, :scope > div > button');
  await expect(labels).toHaveCount(5);
  const computed = await labels.evaluateAll((elements) =>
    elements.map((element) => {
      const spans = element.querySelectorAll(':scope > span');
      const label = spans[spans.length - 1] || element;
      const { fontSize, fontWeight } = getComputedStyle(label);
      return { fontSize, fontWeight };
    })
  );

  expect(computed).toEqual(
    Array(5).fill({ fontSize: '10px', fontWeight: '600' })
  );
});
