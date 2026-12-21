import { test, expect, type Page, type Route } from '@playwright/test';

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

const folders = [{
  id: 'folder-1', name: 'Brand assets', color: null, parentId: null,
  children: [], _count: { files: 30, children: 0 },
}];

const libraryFiles = [
  ...Array.from({ length: 30 }, (_, index) => ({
    id: `shared-${String(index + 1).padStart(2, '0')}`,
    name: `shared-${index + 1}.png`, originalName: `Shared logo ${String(index + 1).padStart(2, '0')}`,
    path: '/mock-file.png', thumbnail: null, alt: null, thumbnailTimestamp: null,
    fileSize: 100 + index, type: 'image', tags: null, description: null, folderId: 'folder-1',
    folder: { id: 'folder-1', name: 'Brand assets' },
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    usageCount: 30 - index,
    lastUsedAt: new Date(Date.UTC(2026, 1, 1, 0, 0, 29 - index)).toISOString(),
  })),
  ...['video', 'document', 'audio'].map((type) => ({
    id: `${type}-1`, name: `${type}-1`, originalName: `${type} example`,
    path: '/mock-file.png', thumbnail: null, alt: null, thumbnailTimestamp: null,
    fileSize: 100, type, tags: null, description: null, folderId: null, folder: null,
    createdAt: '2026-01-01T00:00:00.000Z', usageCount: 0, lastUsedAt: null,
  })),
];

async function installMocks(page: Page) {
  const state = { requests: [] as URL[] };
  await page.route('**/*', async (route) => {
    const request = route.request();
    const method = request.method();
    const url = new URL(request.url());
    const pathname = url.pathname.startsWith('/api/') ? url.pathname.slice(4) : url.pathname;

    if (url.hostname.endsWith('.ingest.us.sentry.io')) return json(route, {});
    if (url.hostname === 'www.gravatar.com') return route.fulfill({ status: 204 });
    if (pathname === '/mock-file.png') {
      return route.fulfill({
        status: 200, contentType: 'image/png',
        body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL9WQAAAABJRU5ErkJggg==', 'base64'),
      });
    }
    if (method === 'GET' && pathname === '/user/self') {
      return json(route, {
        id: 'e2e-user', email: 'qa@example.test', orgId: 'e2e-org', role: 'owner', tier: 'TEAM',
        isSuperAdmin: true, activated: true, setupCompleted: true, profile: {},
      });
    }
    if (method === 'GET' && pathname === '/settings/roles/me') {
      return json(route, { role: 'owner', permissions: [], isSuperAdmin: true });
    }
    if (method === 'GET' && pathname === '/user/organizations') {
      return json(route, [{ id: 'e2e-org', name: 'E2E Org', users: [{ disabled: false }] }]);
    }
    if (method === 'GET' && pathname === '/files/folders') return json(route, folders);
    if (method === 'GET' && pathname === '/files' && request.resourceType() !== 'document') {
      state.requests.push(url);
      const search = (url.searchParams.get('search') || '').toLowerCase();
      const folderId = url.searchParams.get('folderId');
      const type = url.searchParams.get('type');
      const sort = url.searchParams.get('sort') || 'createdAt';
      const order = url.searchParams.get('order') === 'asc' ? 1 : -1;
      const pageNumber = Math.max(1, Number(url.searchParams.get('page')) || 1);
      const limit = Number(url.searchParams.get('limit')) || 24;
      const filtered = libraryFiles.filter((file) =>
        (!search || file.originalName.toLowerCase().includes(search)) &&
        (folderId === 'null' ? file.folderId === null : !folderId || file.folderId === folderId) &&
        (!type || file.type === type)
      );
      const sorted = [...filtered].sort((left, right) => {
        if (sort === 'usageCount') {
          return order * (left.usageCount - right.usageCount) ||
            order * (left.lastUsedAt || '').localeCompare(right.lastUsedAt || '') || left.id.localeCompare(right.id);
        }
        if (sort === 'lastUsedAt') {
          return order * (left.lastUsedAt || '').localeCompare(right.lastUsedAt || '') ||
            order * left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id);
        }
        return order * left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id);
      });
      const start = (pageNumber - 1) * limit;
      return json(route, {
        pages: Math.ceil(sorted.length / limit),
        results: sorted.slice(start, start + limit),
      });
    }
    if (method === 'GET' && ['/announcements', '/notifications', '/integrations/list', '/brands', '/media/fonts'].includes(pathname)) {
      return json(route, []);
    }
    if (method === 'GET' && ['/settings/media/config', '/settings/ai/config', '/settings/storage', '/files/limits'].includes(pathname)) {
      return json(route, {});
    }
    if (method === 'GET' && pathname === '/media/tools/status') {
      return json(route, { operations: {}, tools: {} });
    }

    const isApi = url.origin === 'https://api.postmill.ai' || url.pathname.startsWith('/api/');
    if (isApi) return json(route, {});
    return route.continue();
  });
  return state;
}

test('File Library combines folder, search, type tabs, usage sorts, and server pagination', async ({ page }) => {
  const state = await installMocks(page);
  await page.goto('/files');
  // The top bar names the page "Files"; the library no longer repeats a title.
  await expect(page.getByText('Manage your images, videos, and files', { exact: true })).toBeVisible();

  for (const [label, type] of [['Videos', 'video'], ['Documents', 'document'], ['Audio', 'audio'], ['Photos', 'image']] as const) {
    await page.getByRole('group', { name: 'Filter by file type' }).getByRole('button', { name: label, exact: true }).click();
    await expect.poll(() => state.requests.at(-1)?.searchParams.get('type')).toBe(type);
  }

  await page.getByRole('button', { name: 'All', exact: true }).click();
  await expect(page.getByRole('button', { name: 'All', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText('video example', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Open folder Brand assets', exact: true }).click();
  await expect.poll(() => state.requests.at(-1)?.searchParams.get('folderId')).toBe('folder-1');
  expect(state.requests.at(-1)?.searchParams.has('type')).toBe(false);

  await page.getByPlaceholder('Search files by name, tags...').fill('Shared logo');
  await expect.poll(() => state.requests.at(-1)?.searchParams.get('search')).toBe('Shared logo');
  await page.getByRole('group', { name: 'Filter by file type' }).getByRole('button', { name: 'Photos', exact: true }).click();
  await expect.poll(() => state.requests.at(-1)?.searchParams.get('type')).toBe('image');

  await page.getByLabel('Sort files').selectOption('lastUsedAt-desc');
  await expect.poll(() => state.requests.at(-1)?.searchParams.get('sort')).toBe('lastUsedAt');
  await page.getByLabel('Sort files').selectOption('usageCount-desc');
  await expect.poll(() => state.requests.at(-1)?.searchParams.get('sort')).toBe('usageCount');
  await page.getByRole('button', { name: '2', exact: true }).click();

  await expect.poll(() => state.requests.at(-1)?.searchParams.get('page')).toBe('2');
  const last = state.requests.at(-1)!;
  expect(Object.fromEntries(last.searchParams)).toMatchObject({
    page: '2', folderId: 'folder-1', search: 'Shared logo', type: 'image',
    sort: 'usageCount', order: 'desc', limit: '24',
  });
  await expect(page.getByText('Shared logo 25', { exact: true })).toBeVisible();
  await expect(page.getByText('Shared logo 01', { exact: true })).toHaveCount(0);

  await page.evaluate(() => {
    document.body.classList.remove('light');
    document.body.classList.add('dark');
  });
  const desktopDark = test.info().outputPath('file-library-desktop-dark.png');
  await page.screenshot({ path: desktopDark, fullPage: true });
  await test.info().attach('file-library-desktop-dark', {
    path: desktopDark, contentType: 'image/png',
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'More file types', exact: true }).click();
  await expect(page.getByRole('menu')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.evaluate(() => {
    document.body.classList.remove('dark');
    document.body.classList.add('light');
  });
  const mobileLight = test.info().outputPath('file-library-mobile-light.png');
  await page.screenshot({ path: mobileLight, fullPage: true });
  await test.info().attach('file-library-mobile-light', {
    path: mobileLight, contentType: 'image/png',
  });
});
