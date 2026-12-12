import { expect, test, type Page } from '@playwright/test';

test.beforeEach(({}, testInfo) => {
  test.skip(testInfo.project.name !== 'admin', 'Requires the admin create menu');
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

test('Mantine Popover dropdown keeps its intrinsic padding and border', async ({
  page,
}) => {
  await openDashboard(page);

  // .m_38a85659 is the Mantine v9 Popover dropdown class. Its layer-order
  // position must be above Tailwind's preflight so these base styles win.
  const computed = await page.evaluate(() => {
    const probe = document.createElement('div');
    probe.className = 'm_38a85659';
    // Mantine scopes the dropdown border color to a [data-mantine-color-scheme]
    // ancestor. The attribute must be on the parent (the app does not set it),
    // not on the probe itself, or --popover-border-color stays undefined.
    const scheme = document.createElement('div');
    scheme.setAttribute('data-mantine-color-scheme', 'light');
    scheme.appendChild(probe);
    document.body.appendChild(scheme);
    const style = getComputedStyle(probe);
    const result = {
      paddingTop: style.paddingTop,
      paddingBottom: style.paddingBottom,
      paddingLeft: style.paddingLeft,
      paddingRight: style.paddingRight,
      borderTopWidth: style.borderTopWidth,
      borderBottomWidth: style.borderBottomWidth,
      borderLeftWidth: style.borderLeftWidth,
      borderRightWidth: style.borderRightWidth,
    };
    scheme.remove();
    return result;
  });

  expect(computed.borderTopWidth).toBe('1px');
  expect(computed.borderBottomWidth).toBe('1px');
  expect(computed.borderLeftWidth).toBe('1px');
  expect(computed.borderRightWidth).toBe('1px');
  expect(Number.parseFloat(computed.paddingTop)).toBeGreaterThan(0);
  expect(Number.parseFloat(computed.paddingBottom)).toBeGreaterThan(0);
  expect(Number.parseFloat(computed.paddingLeft)).toBeGreaterThan(0);
  expect(Number.parseFloat(computed.paddingRight)).toBeGreaterThan(0);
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
