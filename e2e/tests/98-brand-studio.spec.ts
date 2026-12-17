import { test, expect, type Page, type Route } from '@playwright/test';

const DESIGN_ID = 'brand-studio-e2e-design';
const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=';

const brands = [
  {
    id: 'brand-a', name: 'Brand A', enabled: true, isDefault: true,
    palette: ['#111111'], fontFamilies: ['A Sans'], customFonts: [],
    preferredFormats: ['ig-post'], logoFileIds: ['logo-a'], assets: [],
    templateCount: 0,
    enforcement: { enabled: true },
  },
  {
    id: 'brand-b', name: 'Brand B', enabled: true, isDefault: false,
    palette: ['#222222'], fontFamilies: ['B Sans'], customFonts: [],
    preferredFormats: ['ig-story'], logoFileIds: ['logo-b'], assets: [],
    templateCount: 1,
    enforcement: { enabled: false },
  },
];

const LONG_TEMPLATE_NAME = 'A very long seasonal launch template name whose complete accessible label must survive visual truncation';

const templateFixtures = [
  { id: 'template-b', name: 'B template', category: 'Brand', isSystem: false, brandProfileId: 'brand-b', doc: { mode: 'image' }, thumbnail: PIXEL },
  { id: 'template-shared', name: 'Shared template', category: 'Social', isSystem: false, brandProfileId: null, doc: { mode: 'image' }, thumbnail: PIXEL },
  { id: 'template-long', name: LONG_TEMPLATE_NAME, category: 'Campaign', isSystem: false, brandProfileId: null, doc: { mode: 'image' }, thumbnail: null },
  { id: 'template-video', name: 'Video launch template', category: 'Video', isSystem: false, brandProfileId: null, doc: { mode: 'video' }, thumbnail: PIXEL },
  { id: 'template-duplicate-a', name: 'Duplicate display name', category: 'Social', isSystem: false, brandProfileId: null, doc: { mode: 'image' }, thumbnail: PIXEL },
  { id: 'template-duplicate-b', name: 'Duplicate display name', category: 'Social', isSystem: false, brandProfileId: null, doc: { mode: 'image' }, thumbnail: PIXEL },
  ...Array.from({ length: 19 }, (_, index) => ({
    id: `template-org-${index + 1}`,
    name: `Org template ${String(index + 1).padStart(2, '0')}`,
    category: index % 2 ? 'Social' : 'Marketing',
    isSystem: false,
    brandProfileId: null,
    doc: { mode: 'image' },
    thumbnail: PIXEL,
  })),
  { id: 'template-system', name: 'System template', category: 'System', isSystem: true, brandProfileId: null, doc: { mode: 'image' }, thumbnail: PIXEL },
];

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

async function installMocks(page: Page, role: 'editor' | 'member' = 'editor') {
  const state = {
    brands: structuredClone(brands),
    templates: structuredClone(templateFixtures),
    ragEnabled: false,
    ragGlobalEnabled: true,
    platformSettingsRequests: 0,
    fontRequests: [] as (string | null)[],
    fileRequests: [] as string[],
    templateRequests: [] as string[],
    designCreates: [] as Array<{ formatId?: string; width: number; height: number }[]>,
    knowledge: [] as { sourceId: string; sourceType: string; content: string; brandId?: string }[],
    doc: {
      version: 13,
      mode: 'image',
      brandProfileId: 'brand-b',
      outputs: [{
        id: 'output', width: 400, height: 400, background: '#ffffff',
        children: [{ id: 'text', type: 'text', text: 'Hello', x: 40, y: 40, width: 200, height: 60, fontFamily: 'B Sans', fontSize: 32, fill: '#222222' }],
      }],
    },
  };

  await page.route('**/*', async (route) => {
    const request = route.request();
    const method = request.method();
    const url = new URL(request.url());
    const rawPathname = url.pathname;
    // Mocks match backend paths without the frontend's `/api` prefix, but decisions
    // about what may be proxied have to see the request as the browser sent it.
    const pathname = rawPathname.startsWith('/api/') ? rawPathname.slice(4) : rawPathname;
    const brandId = url.searchParams.get('brandId');

    if (url.hostname.endsWith('.ingest.us.sentry.io')) return json(route, {});
    if (url.hostname === 'fonts.googleapis.com') return route.fulfill({ status: 200, contentType: 'text/css', body: '' });
    if (url.hostname === 'fonts.gstatic.com') return route.fulfill({ status: 204 });
    if (url.hostname === 'www.gravatar.com') return route.fulfill({ status: 204 });
    if (method === 'GET' && pathname === '/user/self') {
      return json(route, {
        id: role, email: `${role}@example.test`, orgId: 'e2e-org', role,
        isSuperAdmin: false, activated: true, setupCompleted: true, profile: {},
        tier: 'TEAM',
      });
    }
    if (method === 'POST' && pathname === '/user/preferred-language') {
      const body = request.postDataJSON() as { preferredLanguage?: string };
      return json(route, { success: true, preferredLanguage: body.preferredLanguage ?? 'en' });
    }
    if (method === 'GET' && pathname === '/settings/roles/me') {
      return json(route, {
        role, isSuperAdmin: false,
        permissions: [
          'brands:read', 'media:read', 'media:create', 'media:update', 'media:delete',
          'settings:read', 'ai-config:read',
          ...(role === 'editor'
            ? ['brands:create', 'brands:update', 'brands:delete', 'ai-config:update']
            : []),
        ],
      });
    }
    if (method === 'GET' && pathname === '/user/organizations') {
      return json(route, [{ id: 'e2e-org', name: 'E2E Org', users: [{ disabled: false }] }]);
    }
    if (method === 'GET' && pathname === '/campaigns') return json(route, []);
    if (method === 'GET' && pathname.startsWith('/campaigns/for/')) return json(route, []);
    if (method === 'GET' && pathname === '/channels/config') return json(route, []);
    if (method === 'GET' && pathname === '/channels/config/providers') return json(route, []);
    if (method === 'GET' && pathname === '/brands' && (url.origin === 'https://api.postmill.ai' || url.pathname.startsWith('/api/'))) {
      return json(route, state.brands);
    }
    if (method === 'PUT' && pathname.startsWith('/brands/')) {
      const id = pathname.split('/')[2];
      const patch = request.postDataJSON() as Record<string, unknown>;
      const index = state.brands.findIndex((brand) => brand.id === id);
      if (index < 0) return json(route, { message: 'Brand not found' }, 404);
      const normalized = { ...patch } as any;
      if (Array.isArray(patch.palette)) {
        normalized.palette = [];
        normalized.colorRoles = [];
        for (const entry of patch.palette as Array<string | { hex?: string; role?: string }>) {
          const hex = typeof entry === 'string' ? entry : entry.hex;
          if (!hex) continue;
          const index = normalized.palette.length;
          normalized.palette.push(hex);
          if (typeof entry === 'object' && entry.role) normalized.colorRoles.push({ index, hex, role: entry.role });
        }
      }
      if (Array.isArray(patch.logoFileIds)) {
        normalized.logoFileIds = [];
        normalized.logoRoles = [];
        for (const entry of patch.logoFileIds as Array<string | { fileId?: string; role?: string }>) {
          const fileId = typeof entry === 'string' ? entry : entry.fileId;
          if (!fileId) continue;
          normalized.logoFileIds.push(fileId);
          if (typeof entry === 'object' && entry.role) normalized.logoRoles.push({ fileId, role: entry.role });
        }
      }
      state.brands[index] = { ...state.brands[index], ...normalized };
      return json(route, state.brands[index]);
    }
    if (method === 'POST' && /^\/brands\/[^/]+\/default$/.test(pathname)) {
      const id = pathname.split('/')[2];
      if (!state.brands.some((brand) => brand.id === id)) return json(route, { message: 'Brand not found' }, 404);
      state.brands.forEach((brand) => { brand.isDefault = brand.id === id; });
      return json(route, state.brands.find((brand) => brand.id === id));
    }
    if (method === 'DELETE' && /^\/brands\/[^/]+$/.test(pathname)) {
      const id = pathname.split('/')[2];
      const index = state.brands.findIndex((brand) => brand.id === id);
      if (index < 0) return json(route, { message: 'Brand not found' }, 404);
      state.brands.splice(index, 1);
      return json(route, { success: true });
    }
    if (method === 'POST' && pathname === '/brands') {
      const body = request.postDataJSON() as {
        name: string;
        instructions?: string;
        palette?: Array<string | { hex?: string; role?: string }>;
        logoFileIds?: Array<string | { fileId?: string; role?: string }>;
      };
      const created: any = {
        id: `brand-${state.brands.length + 1}`, name: body.name, instructions: body.instructions,
        enabled: true, isDefault: false, palette: [], colorRoles: [], fontFamilies: [], customFonts: [],
        preferredFormats: [], logoFileIds: [], logoRoles: [], assets: [], templateCount: 0, enforcement: {},
      };
      for (const entry of body.palette || []) {
        const hex = typeof entry === 'string' ? entry : entry.hex;
        if (!hex) continue;
        const index = created.palette.length;
        created.palette.push(hex);
        if (typeof entry === 'object' && entry.role) created.colorRoles.push({ index, hex, role: entry.role });
      }
      for (const entry of body.logoFileIds || []) {
        const fileId = typeof entry === 'string' ? entry : entry.fileId;
        if (!fileId) continue;
        created.logoFileIds.push(fileId);
        if (typeof entry === 'object' && entry.role) created.logoRoles.push({ fileId, role: entry.role });
      }
      state.brands.push(created);
      return json(route, created, 201);
    }
    if (method === 'GET' && pathname === '/rag/status') {
      const legacy = url.searchParams.get('scope') === 'unassigned';
      return json(route, {
        enabled: state.ragGlobalEnabled && state.ragEnabled,
        globalEnabled: state.ragGlobalEnabled,
        organizationEnabled: state.ragEnabled,
        indexedItems: state.knowledge.filter((item) => legacy ? !item.brandId : item.brandId === brandId).length,
        lastIndexed: null, embeddingModel: 'test/embedding', vectorStore: 'pgvector',
      });
    }
    if (method === 'PUT' && pathname === '/rag/enabled') {
      state.ragEnabled = true;
      return json(route, { ragEnabled: true });
    }
    if (method === 'GET' && pathname === '/rag/items') {
      const legacy = url.searchParams.get('scope') === 'unassigned';
      const items = state.knowledge.filter((item) => legacy ? !item.brandId : item.brandId === brandId);
      return json(route, {
        items: items.map((item) => ({
          sourceId: item.sourceId, sourceType: item.sourceType,
          indexedDate: '2026-01-01T00:00:00.000Z', chunkCount: 1, charCount: item.content.length,
        })),
        total: items.length, offset: 0, limit: 20,
      });
    }
    if (method === 'DELETE' && pathname.startsWith('/rag/items/')) {
      const sourceId = decodeURIComponent(pathname.split('/').pop() || '');
      const legacy = url.searchParams.get('scope') === 'unassigned';
      state.knowledge = state.knowledge.filter((item) => !(
        item.sourceId === sourceId && (legacy ? !item.brandId : item.brandId === brandId)
      ));
      return json(route, { success: true });
    }
    if (method === 'POST' && pathname === '/rag/index') {
      const body = request.postDataJSON() as { sourceType: string; content: string; brandId: string; sourceId?: string };
      const sourceId = body.sourceId || `text_${state.knowledge.length + 1}`;
      state.knowledge.push({ sourceId, sourceType: body.sourceType, content: body.content, brandId: body.brandId });
      return json(route, { success: true, sourceId, sourceType: body.sourceType });
    }
    if (method === 'POST' && pathname === '/rag/backfill') {
      const body = request.postDataJSON() as { brandId: string };
      state.knowledge.push({ sourceId: 'post-1', sourceType: 'post', content: 'Backfilled brand post', brandId: body.brandId });
      return json(route, { status: 'completed', indexed: 1 });
    }
    if (method === 'POST' && pathname === '/rag/search') {
      const body = request.postDataJSON() as { query: string; brandId: string };
      return json(route, {
        results: state.knowledge.filter((item) => item.brandId === body.brandId && item.content.includes(body.query))
          .map((item) => ({ text: item.content, sourceType: item.sourceType, sourceId: item.sourceId, score: 1 })),
      });
    }
    if (method === 'GET' && pathname === '/media/fonts') {
      state.fontRequests.push(brandId === 'null' ? null : brandId);
      return json(route, [{ fileId: 'font-b', family: 'B Custom', path: '/font-b.ttf', weights: [400], serverRender: true }]);
    }
    if (method === 'GET' && pathname === '/rag/settings') {
      state.platformSettingsRequests += 1;
      return json(route, { message: 'Super admin access required' }, 403);
    }
    if (method === 'GET' && pathname === '/files/by-ids') {
      state.fileRequests.push(`${pathname}${url.search}`);
      const ids = (url.searchParams.get('ids') || '').split(',');
      if (ids.length > 100) return json(route, { message: 'At most 100 file ids may be requested' }, 400);
      const files = [
        { id: 'logo-a', path: PIXEL, name: 'logo-a.png' },
        { id: 'logo-b', path: PIXEL, name: 'logo-b.png' },
        { id: 'ref-a', path: PIXEL, name: 'ref-a.png' },
      ];
      return json(route, { results: files.filter((file) => ids.includes(file.id)) });
    }
    if (method === 'GET' && pathname === '/files/folders') return json(route, []);
    if (method === 'GET' && pathname === '/files') {
      state.fileRequests.push(`${pathname}${url.search}`);
      return json(route, {
        pages: 1,
        results: [
          { id: 'logo-a', path: PIXEL, name: 'logo-a.png', originalName: 'logo-a.png', type: 'image', fileSize: 1, tags: null, folderId: null, thumbnail: null, createdAt: '2026-01-01T00:00:00.000Z' },
          { id: 'logo-b', path: PIXEL, name: 'logo-b.png', originalName: 'logo-b.png', type: 'image', fileSize: 1, tags: null, folderId: null, thumbnail: null, createdAt: '2026-01-01T00:00:00.000Z' },
          { id: 'ref-a', path: PIXEL, name: 'ref-a.png', originalName: 'ref-a.png', type: 'image', fileSize: 1, tags: null, folderId: null, thumbnail: null, createdAt: '2026-01-01T00:00:00.000Z' },
        ],
      });
    }
    if (method === 'GET' && pathname === '/media/design-templates') {
      state.templateRequests.push(`${pathname}${url.search}`);
      const query = (url.searchParams.get('query') || '').trim().toLowerCase();
      const scoped = state.templates.filter((template) =>
        (url.searchParams.get('scope') === 'org' ? !template.isSystem : true) &&
        (!query || template.name.toLowerCase().includes(query) || template.category.toLowerCase().includes(query)),
      );
      const ordered = [...scoped].sort((a, b) =>
        Number(b.brandProfileId === brandId) - Number(a.brandProfileId === brandId) ||
        Number(b.isSystem) - Number(a.isSystem) ||
        a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
      );
      if (!url.searchParams.has('page') && !url.searchParams.has('limit')) return json(route, ordered);
      const pageNumber = Math.max(1, Number(url.searchParams.get('page')) || 1);
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 24));
      const start = (pageNumber - 1) * limit;
      return json(route, {
        templates: ordered.slice(start, start + limit),
        total: ordered.length,
        page: pageNumber,
        limit,
      });
    }
    if (method === 'PUT' && /^\/media\/design-templates\/[^/]+$/.test(pathname)) {
      const id = decodeURIComponent(pathname.split('/').pop() || '');
      const index = state.templates.findIndex((template) => template.id === id && !template.isSystem);
      if (index < 0) return json(route, { message: 'Template not found' }, 404);
      const body = request.postDataJSON() as { brandProfileId?: string | null };
      state.templates[index] = { ...state.templates[index], brandProfileId: body.brandProfileId ?? null };
      return json(route, state.templates[index]);
    }
    if (method === 'GET' && pathname === '/media/designs') {
      return json(route, { designs: [], total: 0 });
    }
    if (method === 'POST' && pathname === '/media/designs') {
      const body = request.postDataJSON() as {
        name?: string;
        doc?: { outputs?: { formatId?: string; width: number; height: number }[] };
      };
      state.designCreates.push(body.doc?.outputs || []);
      return json(route, { id: DESIGN_ID, name: body.name || 'Preferred format workflow', doc: body.doc }, 201);
    }
    if (method === 'GET' && pathname === `/media/designs/${DESIGN_ID}`) {
      return json(route, { id: DESIGN_ID, name: 'Brand workflow', doc: state.doc });
    }
    if (method === 'PUT' && pathname === `/media/designs/${DESIGN_ID}`) {
      const body = request.postDataJSON() as { doc?: typeof state.doc };
      if (body.doc) state.doc = body.doc;
      return json(route, { id: DESIGN_ID, name: 'Brand workflow', doc: state.doc });
    }
    if (method === 'GET' && pathname === `/media/designs/${DESIGN_ID}/versions`) return json(route, []);
    if (method === 'GET' && ['/announcements', '/notifications', '/integrations/list'].includes(pathname)) return json(route, []);
    if (method === 'GET' && ['/settings/media/config', '/settings/ai/config', '/settings/storage', '/files/limits'].includes(pathname)) return json(route, {});
    if (method === 'GET' && pathname === '/media/tools/status') return json(route, { operations: {}, tools: {} });

    const frontendOrigin = process.env.E2E_FRONTEND_ORIGIN;
    if (frontendOrigin && url.origin === 'https://app.postmill.ai' && !rawPathname.startsWith('/api/')) {
      const frontend = new URL(frontendOrigin);
      if (frontend.protocol !== 'http:' || !['localhost', '127.0.0.1', '::1', '[::1]'].includes(frontend.hostname)) {
        throw new Error('E2E_FRONTEND_ORIGIN must be a loopback HTTP origin');
      }
      const headers = { ...request.headers() };
      delete headers.host;
      delete headers['content-length'];
      const response = await fetch(`${frontendOrigin}${pathname}${url.search}`, {
        method, headers, body: request.postDataBuffer() ?? undefined,
      });
      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        if (!['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(key)) responseHeaders[key] = value;
      });
      return route.fulfill({ status: response.status, headers: responseHeaders, body: Buffer.from(await response.arrayBuffer()) });
    }

    if (url.origin === 'https://api.postmill.ai') {
      return method === 'GET' ? json(route, {}) : json(route, { message: 'Unexpected API mutation blocked' }, 503);
    }
    return route.continue();
  });
  return state;
}

test('editor uses two Brand Kits, Knowledge, and persistent Designer modes', async ({ page }) => {
  test.setTimeout(120_000);
  page.on('pageerror', (error) => console.log('BRAND_STUDIO_PAGE_ERROR', error.stack));
  page.on('console', (message) => {
    if (message.type() === 'error') console.log('BRAND_STUDIO_CONSOLE_ERROR', message.text());
  });
  page.on('response', (response) => {
    const path = new URL(response.url()).pathname;
    if (path.endsWith('/user/self')) {
      void response.json().then((body) => console.log('BRAND_STUDIO_USER', JSON.stringify(body))).catch(() => {});
    }
    if (path.endsWith('/brands')) {
      console.log('BRAND_STUDIO_BRANDS_STATUS', response.status());
      void response.json().then((body) => console.log('BRAND_STUDIO_BRANDS_BODY', JSON.stringify(body))).catch(() => {});
    }
  });
  const state = await installMocks(page);
  page.on('framenavigated', (frame) => console.log('BRAND_STUDIO_NAVIGATE', frame.url()));
  Object.assign(state.brands.find((brand) => brand.id === 'brand-b')!, {
    assets: Array.from({ length: 150 }, (_, index) => ({ fileId: `bulk-asset-${index}`, url: PIXEL })),
    introFileId: 'ref-a',
    outroFileId: 'ref-a',
  });

  await page.goto('/brands/brand-b/kit');
  console.log('BRAND_STUDIO_CURRENT_URL', page.url());
  await expect(page.getByText('Brand Kit', { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Remove B Sans', exact: true })).toBeVisible();
  await expect(page.getByText('B template', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Assign Shared template', exact: true })).toBeVisible();
  expect(state.templateRequests.filter((request) => request.includes('scope=org'))).toHaveLength(1);
  expect(state.fileRequests.some((request) => request.startsWith('/files/by-ids'))).toBe(true);
  expect(state.fileRequests.filter((request) => /[?&]page=[2-9]/.test(request))).toHaveLength(0);
  const lookedUpIds = state.fileRequests
    .filter((request) => request.startsWith('/files/by-ids'))
    .flatMap((request) => (new URL(request, 'https://app.postmill.ai').searchParams.get('ids') || '').split(','))
    .sort();
  expect(lookedUpIds).toEqual(['logo-b', 'ref-a']);
  await expect(page.getByRole('img', { name: 'logo-b.png', exact: true })).toBeVisible();

  await page.goto('/brands/brand-b/knowledge');
  await page.getByRole('button', { name: 'Enable Knowledge', exact: true }).click();
  await expect(page.getByText('Knowledge enabled for this organization')).toBeVisible();
  await expect(page.getByText('Items the AI learned', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '+ Add Content', exact: true }).click();
  await page.getByPlaceholder('Paste or type something for the AI to learn...').fill('Brand B launch fact');
  await page.getByRole('button', { name: 'Add to Knowledge', exact: true }).click();
  await expect(page.getByText('text_1', { exact: true })).toBeVisible();
  expect(state.knowledge.every((item) => item.brandId === 'brand-b')).toBe(true);

  await page.getByPlaceholder('Search what the AI knows…').fill('Brand B launch');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.getByText('Brand B launch fact', { exact: true }).last()).toBeVisible();

  await page.getByRole('button', { name: 'Learn from my posts', exact: true }).click();
  await expect(page.getByText('post-1', { exact: true })).toBeVisible();
  expect(state.knowledge.every((item) => item.brandId === 'brand-b')).toBe(true);

  await page.goto(`/media/designer?designId=${DESIGN_ID}`);
  await expect(page.getByRole('textbox', { name: 'Design name' })).toHaveValue('Brand workflow');
  await page.getByRole('button', { name: 'Brand', exact: true }).first().click();
  const picker = page.getByLabel('Brand Profile', { exact: true });
  await expect(picker).toHaveValue('brand-b');

  await picker.selectOption('brand-a');
  await expect(picker).toHaveValue('brand-a');
  await expect(page.getByText('Off-brand elements detected', { exact: true })).toBeVisible();
  await picker.selectOption('brand-b');
  await expect(picker).toHaveValue('brand-b');
  await expect(page.getByText('Off-brand elements detected', { exact: true })).toHaveCount(0);

  await page.getByRole('button', { name: 'Remove logo', exact: true }).click();
  // toggleLogo persists the change without awaiting the PUT, so wait for the refreshed brand list.
  await expect.poll(
    () => state.brands.find((brand) => brand.id === 'brand-b')?.logoFileIds,
  ).toEqual([]);
  expect(state.doc.outputs[0].children).toHaveLength(1);

  await picker.selectOption('');
  await expect(picker).toHaveValue('');
  await expect.poll(() => state.doc.brandProfileId).toBeNull();
  await expect.poll(() => state.fontRequests.at(-1)).toBeNull();
  expect(state.platformSettingsRequests).toBe(0);
});

test('Brand Kit deep links and visual roles survive save, reload, and mobile navigation', async ({ page }) => {
  const state = await installMocks(page);
  Object.assign(state.brands.find((brand) => brand.id === 'brand-a')!, {
    palette: ['#111111', '#222222'],
    colorRoles: [{ index: 0, hex: '#111111', role: 'primary' }],
    logoFileIds: ['logo-a', 'logo-b'],
    logoRoles: [{ fileId: 'logo-a', role: 'main' }],
    fontFamilies: ['Legacy Sans'],
  });

  await page.goto('/brands/brand-a/kit#fonts');
  await expect(page.getByRole('button', { name: 'Remove Legacy Sans', exact: true })).toBeVisible();
  await expect(page.getByText('B Custom', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Search and add a font…', exact: true }).click();
  await page.getByPlaceholder('Search fonts...').fill('Inter');
  await page.getByRole('button', { name: 'Inter', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Remove Inter', exact: true })).toBeVisible();

  await page.getByRole('link', { name: 'Colors', exact: true }).first().click();
  await page.getByRole('combobox', { name: 'Color role for #222222', exact: true }).selectOption('background');
  await expect(page.getByRole('status', { name: 'Brand Kit save status' })).toHaveText('Unsaved changes');
  await page.getByRole('link', { name: 'Logos', exact: true }).first().click();
  await page.getByRole('combobox', { name: 'Logo role for logo-b.png', exact: true }).selectOption('icon');
  await expect(page.getByText('Icon', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('status', { name: 'Brand Kit save status' })).toHaveText('All changes saved');
  await page.reload();
  await expect(page.getByRole('combobox', { name: 'Color role for #222222', exact: true })).toHaveValue('background');
  await expect(page.getByRole('combobox', { name: 'Logo role for logo-b.png', exact: true })).toHaveCount(0);
  await expect(page.getByText('Icon', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Remove Inter', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Remove Legacy Sans', exact: true })).toBeVisible();
  await expect(page.getByText('B Custom', { exact: true })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 800 });
  await page.getByRole('combobox', { name: 'Color role for #111111', exact: true }).selectOption('text');
  await page.getByRole('button', { name: 'More Brand Kit sections', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Templates', exact: true }).click();
  await expect(page).toHaveURL(/#templates$/);
  await page.getByRole('link', { name: 'Colors', exact: true }).first().click();
  await expect(page.getByRole('combobox', { name: 'Color role for #111111', exact: true })).toHaveValue('text');
  await expect(page.getByRole('status', { name: 'Brand Kit save status' })).toHaveText('Unsaved changes');
});

test('Voice & Tone overrides are platform-aware, searchable, and persistent', async ({ page }) => {
  const state = await installMocks(page);
  Object.assign(state.brands.find((brand) => brand.id === 'brand-a')!, {
    enabled: true,
    language: 'en',
    instructions: 'English base voice',
    platformInstructions: {
      'instagram-1': 'Instagram English',
      'disabled-1': 'Keep disabled',
      'removed-1': 'Keep removed',
    },
    languageProfiles: {
      en: {
        instructions: 'English base voice',
        overrides: {
          'instagram-1': 'Instagram English',
          'disabled-1': 'Keep disabled',
          'removed-1': 'Keep removed',
        },
      },
      fr: {
        instructions: 'Voix française',
        overrides: {
          'linkedin-1': 'LinkedIn français',
          'removed-1': 'Conserver le canal supprimé',
        },
      },
    },
  });
  await page.route('**/integrations/list', (route) => json(route, {
    integrations: [
      {
        id: 'instagram-1', name: 'Postmill AI', display: 'instagram-profile',
        identifier: 'instagram-standalone', providerName: 'Instagram',
      },
      {
        id: 'linkedin-1', name: 'Postmill AI', display: 'linkedin-profile',
        identifier: 'linkedin-page', providerName: 'LinkedIn',
      },
      {
        id: 'disabled-1', name: 'Disabled Account', display: 'disabled-profile',
        identifier: 'x', providerName: 'X', disabled: true,
      },
    ],
  }));

  await page.goto('/brands/brand-a/voice');
  const picker = page.getByRole('combobox', { name: 'Select Channel' });
  const listbox = page.getByRole('listbox', { name: 'Select Channel' });
  await expect(picker).toBeVisible();
  await expect(page.getByText('Unavailable channel (removed-1)', { exact: true })).toBeVisible();
  await expect(page.getByText('X · Disabled Account', { exact: true })).toBeVisible();
  await expect(page.getByText('(Disabled)', { exact: true })).toBeVisible();
  await expect(page.getByText(/instagram-standalone|linkedin-page/)).toHaveCount(0);

  await picker.fill('Postmill AI');
  await expect(listbox.getByRole('option', { name: 'Instagram · Postmill AI' })).toBeVisible();
  await expect(listbox.getByRole('option', { name: 'LinkedIn · Postmill AI' })).toBeVisible();
  await picker.fill('Disabled Account');
  await expect(page.getByText('No channels found', { exact: true })).toBeVisible();
  await expect(listbox.getByText('Disabled Account', { exact: true })).toHaveCount(0);
  await picker.press('Escape');
  await expect(listbox).toBeHidden();

  await picker.fill('LinkedIn');
  await expect(listbox.getByRole('option', { name: 'LinkedIn · Postmill AI' })).toBeVisible();
  await expect(listbox.getByRole('option', { name: 'Instagram · Postmill AI' })).toHaveCount(0);
  await picker.press('ArrowDown');
  await picker.press('Enter');
  const englishEditor = page.getByLabel('Instructions for LinkedIn · Postmill AI', { exact: true });
  await expect(englishEditor).toBeVisible();
  await englishEditor.fill('LinkedIn English updated');

  await page.getByRole('combobox', { name: 'Language' }).selectOption('fr');
  await picker.fill('Instagram');
  await picker.press('ArrowDown');
  await picker.press('Enter');
  const frenchEditor = page.getByLabel('Instructions for Instagram · Postmill AI', { exact: true });
  await expect(frenchEditor).toBeVisible();
  await frenchEditor.fill('Instagram français');

  await page.getByRole('combobox', { name: 'Language' }).selectOption('en');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Brand profile saved', { exact: true })).toBeVisible();
  const saved = state.brands.find((brand) => brand.id === 'brand-a') as any;
  expect(saved.languageProfiles.en.overrides).toEqual({
    'instagram-1': 'Instagram English',
    'disabled-1': 'Keep disabled',
    'removed-1': 'Keep removed',
    'linkedin-1': 'LinkedIn English updated',
  });
  expect(saved.languageProfiles.fr.overrides).toEqual({
    'linkedin-1': 'LinkedIn français',
    'removed-1': 'Conserver le canal supprimé',
    'instagram-1': 'Instagram français',
  });
  expect(saved.platformInstructions).toEqual(saved.languageProfiles.en.overrides);

  await page.reload();
  await expect(page.getByText('Unavailable channel (removed-1)', { exact: true })).toBeVisible();
  await expect(page.getByText('X · Disabled Account', { exact: true })).toBeVisible();
  await picker.fill('LinkedIn');
  await picker.press('ArrowDown');
  await picker.press('Enter');
  await expect(page.getByLabel('Instructions for LinkedIn · Postmill AI', { exact: true }))
    .toHaveValue('LinkedIn English updated');
  await page.getByRole('combobox', { name: 'Language' }).selectOption('fr');
  await picker.fill('Instagram');
  await picker.press('ArrowDown');
  await picker.press('Enter');
  await expect(page.getByLabel('Instructions for Instagram · Postmill AI', { exact: true }))
    .toHaveValue('Instagram français');

  await page.setViewportSize({ width: 390, height: 800 });
  await picker.fill('LinkedIn');
  await expect(listbox.getByRole('option', { name: 'LinkedIn · Postmill AI' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await picker.press('Escape');
  await picker.scrollIntoViewIfNeeded();
});

test('editor searches and assigns a paged visual template browser without duplicate ids', async ({ page }) => {
  const state = await installMocks(page);
  const orgTemplateCount = templateFixtures.filter((template) => !template.isSystem).length;

  await page.goto('/brands/brand-b/kit');
  const cards = page.locator('[data-template-id]');
  await expect(cards).toHaveCount(24);
  await expect(page.getByRole('img', { name: 'B template preview', exact: true })).toBeVisible();
  await expect(page.locator('[data-template-id="template-system"]')).toHaveCount(0);

  await page.getByRole('textbox', { name: 'Search templates' }).fill('video launch');
  await expect(cards).toHaveCount(1);
  await expect(page.getByRole('img', { name: 'Video launch template preview', exact: true })).toBeVisible();
  await expect(page.locator('[data-template-id="template-video"] span').filter({ hasText: /^Video$/i }).first()).toBeVisible();

  await page.getByRole('textbox', { name: 'Search templates' }).fill('');
  await expect(cards).toHaveCount(24);
  await page.getByRole('button', { name: 'Load more', exact: true }).click();
  await expect(cards).toHaveCount(orgTemplateCount);
  const ids = await cards.evaluateAll((elements) => elements.map((element) => element.getAttribute('data-template-id')));
  expect(new Set(ids).size).toBe(orgTemplateCount);
  await expect(page.getByText('Duplicate display name', { exact: true })).toHaveCount(2);
  await expect(page.getByRole('button', { name: `Assign ${LONG_TEMPLATE_NAME}`, exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Assign Shared template', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Unassign Shared template', exact: true })).toBeVisible();
  await expect(page.locator('[data-template-id="template-shared"]')).toHaveCount(1);
  await expect(page.getByRole('list', { name: 'Assigned to this brand' }).locator('[data-template-id="template-shared"]')).toHaveCount(1);
  await expect(page.getByRole('list', { name: 'Available templates' }).locator('[data-template-id="template-shared"]')).toHaveCount(0);

  await page.getByRole('button', { name: 'Unassign Shared template', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Assign Shared template', exact: true })).toBeVisible();
  await expect(page.locator('[data-template-id="template-shared"]')).toHaveCount(1);
  await expect(page.getByRole('list', { name: 'Assigned to this brand' }).locator('[data-template-id="template-shared"]')).toHaveCount(0);

  for (const request of state.templateRequests) {
    const url = new URL(request, 'https://app.postmill.ai');
    expect(url.searchParams.get('limit')).toBe('24');
    expect(Number(url.searchParams.get('page'))).toBeGreaterThanOrEqual(1);
  }
});

test('editor manages card logos, default state, and confirmed deletion', async ({ page }) => {
  const state = await installMocks(page);
  await page.goto('/brands');

  await expect(page.locator('[data-brand-id]')).toHaveCount(2);
  await expect(page.getByRole('heading', { name: 'Brand Studio', exact: true, level: 1 })).toHaveCount(1);
  await page.getByRole('button', { name: 'Change logo for Brand A', exact: true }).click();
  const picker = page.getByTestId('media-picker');
  await expect(picker).toBeVisible();
  await picker.getByRole('button').filter({ hasText: 'logo-b.png' }).first().click();
  await expect.poll(() => state.brands.find((brand) => brand.id === 'brand-a')?.logoFileIds).toEqual(['logo-b']);
  expect(state.brands.find((brand) => brand.id === 'brand-b')?.logoFileIds).toEqual(['logo-b']);

  await page.getByRole('button', { name: 'Actions for Brand B', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Set as Default', exact: true }).click();
  await expect.poll(() => state.brands.find((brand) => brand.id === 'brand-b')?.isDefault).toBe(true);
  await expect.poll(() => state.brands.find((brand) => brand.id === 'brand-a')?.isDefault).toBe(false);

  await page.getByRole('button', { name: 'Actions for Brand A', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  await page.getByRole('button', { name: 'No, cancel!', exact: true }).click();
  expect(state.brands).toHaveLength(2);

  await page.getByRole('button', { name: 'Actions for Brand A', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  await page.getByRole('button', { name: 'Yes, delete it!', exact: true }).click();
  await expect(page.locator('[data-brand-id]')).toHaveCount(1);
  expect(state.brands.map((brand) => brand.id)).toEqual(['brand-b']);
});

test('New brand dialog supports keyboard dismissal and narrow card layouts', async ({ page }) => {
  const state = await installMocks(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/brands');

  await expect(page.locator('[data-brand-id]')).toHaveCount(2);
  await expect(page.getByRole('button', { name: '+ New brand', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await page.getByRole('button', { name: '+ New brand', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New brand', exact: true });
  const name = dialog.getByRole('textbox', { name: 'Brand name (required)', exact: true });
  await expect(name).toBeFocused();
  await name.fill('Discarded brand');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  expect(state.brands).toHaveLength(2);

  await page.getByRole('button', { name: 'Create Brand', exact: true }).click();
  await dialog.getByRole('textbox', { name: 'Brand name (required)', exact: true }).fill('Narrow brand');
  await dialog.getByRole('button', { name: 'Create brand', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('[data-brand-id]')).toHaveCount(3);
  await expect(page.locator('[data-brand-id]').filter({ hasText: 'Narrow brand' })).toBeVisible();
  expect(state.brands.find((brand) => brand.name === 'Narrow brand')).toMatchObject({ name: 'Narrow brand' });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await page.getByRole('button', { name: 'Create Brand', exact: true }).click();
  await dialog.getByRole('textbox', { name: 'Brand name (required)', exact: true }).fill('Rich visuals');
  await dialog.getByRole('textbox', { name: /What does this brand do/ }).fill('Rich description');
  await dialog.getByRole('button', { name: 'Add a logo', exact: true }).click();
  const createPicker = page.getByTestId('media-picker');
  await createPicker.getByRole('button').filter({ hasText: 'logo-a.png' }).first().click();
  await expect(dialog.getByRole('img', { name: 'New brand logo preview' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Add color', exact: true }).click();
  await dialog.getByRole('button', { name: 'Create brand', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  const richCard = page.locator('[data-brand-id]').filter({ hasText: 'Rich visuals' });
  await expect(richCard.getByRole('img', { name: 'Rich visuals logo' })).toBeVisible();
  await expect(richCard.getByRole('img', { name: '#2b5cd3', exact: true })).toBeVisible();
  expect(state.brands.find((brand) => brand.name === 'Rich visuals')).toMatchObject({
    instructions: 'Rich description',
    palette: ['#2b5cd3'],
    logoFileIds: ['logo-a'],
    logoRoles: [{ fileId: 'logo-a', role: 'main' }],
  });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('member can read Brand Kits and Knowledge but cannot mutate them', async ({ page }) => {
  const state = await installMocks(page, 'member');

  await page.goto('/brands');
  await expect(page.getByRole('heading', { name: 'Brand Studio', exact: true, level: 1 })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create Brand', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '+ New brand', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Change logo for / })).toHaveCount(0);
  await page.getByRole('button', { name: 'Actions for Brand A', exact: true }).click();
  await page.getByRole('menuitem', { name: 'View', exact: true }).click();
  await expect(page).toHaveURL(/\/brands\/brand-a\/voice$/);

  await page.goto('/brands/brand-a/kit');
  await expect(page.getByText('Brand Kit', { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add logo', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '+ Upload font (.ttf, .otf, .woff2)', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Assign / })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Unassign / })).toHaveCount(0);

  await page.goto('/brands/brand-a/knowledge');
  await expect(page.getByText('Knowledge is turned off for this organization. Ask an administrator with AI settings permission to enable it.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Enable Knowledge', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '+ Add Content', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Learn from my posts', exact: true })).toBeDisabled();

  await page.goto(`/media/designer?designId=${DESIGN_ID}`);
  await page.getByRole('button', { name: 'Brand', exact: true }).first().click();
  await expect(page.getByRole('button', { name: 'Remove logo', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Choose intro video…', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Remove B Custom', exact: true })).toHaveCount(0);
  expect(state.platformSettingsRequests).toBe(0);
});

test('legacy Knowledge remains visible and deletable without exposing brand content', async ({ page }) => {
  const state = await installMocks(page);
  state.knowledge.push(
    { sourceId: 'legacy-note', sourceType: 'text', content: 'Pre-upgrade fact' },
    { sourceId: 'brand-note', sourceType: 'text', content: 'Brand-only fact', brandId: 'brand-a' },
  );

  await page.goto('/brands/knowledge');
  await expect(page.getByText('Unassigned Knowledge', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('legacy-note', { exact: true })).toBeVisible();
  await expect(page.getByText('brand-note', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByText('legacy-note', { exact: true })).toHaveCount(0);
  expect(state.knowledge).toEqual([
    { sourceId: 'brand-note', sourceType: 'text', content: 'Brand-only fact', brandId: 'brand-a' },
  ]);
});

test('an org cannot enable Knowledge while the operator switch is off', async ({ page }) => {
  const state = await installMocks(page);
  state.ragGlobalEnabled = false;

  await page.goto('/brands/brand-a/knowledge');
  await expect(page.getByText('Knowledge is turned off for this deployment. Contact the platform operator to turn it on.', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Enable Knowledge', exact: true })).toHaveCount(0);
  expect(state.ragEnabled).toBe(false);
  expect(state.platformSettingsRequests).toBe(0);
});


test('preferred formats survive legacy save and drive Start a design in priority order', async ({ page }) => {
  const state = await installMocks(page);
  const brand = state.brands.find((candidate) => candidate.id === 'brand-a')!;
  const initialPreferences = [
    'legacy-format',
    'linkedin-post',
    'ig-story',
    'tiktok-video',
    'ig-post',
  ];
  brand.preferredFormats = initialPreferences;

  await page.goto('/brands/brand-a/kit#formats');
  await expect(page.getByRole('tab', { name: 'Image (3)', exact: true })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Video (1)', exact: true })).toBeVisible();
  const legacy = page.getByRole('checkbox', { name: 'Saved legacy format legacy-format', exact: true });
  await expect(legacy).toBeChecked();
  await expect(page.locator('input[data-format-id="ig-story"]')).toBeChecked();

  const xPost = page.locator('input[data-format-id="x-post"]');
  await xPost.focus();
  await page.keyboard.press('Space');
  await expect(xPost).toBeChecked();
  await page.getByRole('tab', { name: 'Video (1)', exact: true }).click();
  await expect(page.locator('input[data-format-id="tiktok-video"]')).toBeChecked();
  await expect(legacy).toBeChecked();
  await page.getByRole('tab', { name: 'Image (4)', exact: true }).click();

  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('status', { name: 'Brand Kit save status' })).toHaveText('All changes saved');
  expect(state.brands.find((candidate) => candidate.id === 'brand-a')!.preferredFormats).toEqual([...initialPreferences, 'x-post']);

  await page.reload();
  await expect(page.getByRole('tab', { name: 'Image (4)', exact: true })).toBeVisible();
  await expect(page.locator('input[data-format-id="x-post"]')).toBeChecked();
  await expect(page.getByRole('checkbox', { name: 'Saved legacy format legacy-format', exact: true })).toBeChecked();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('input[data-format-id="x-post"]')).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'Saved legacy format legacy-format', exact: true })).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 1000 });

  await page.goto('/media/designer');
  await page.getByRole('button', { name: /New Photo Image design/ }).click();
  const selectedImageIds = await page.locator('[data-format-id][aria-pressed="true"]')
    .evaluateAll((elements) => elements.map((element) => element.getAttribute('data-format-id')));
  expect(selectedImageIds).toEqual(['linkedin-post', 'ig-story', 'ig-post', 'x-post']);
  await expect(page.locator('[data-format-id="legacy-format"]')).toHaveCount(0);
  await expect(page.locator('[data-format-id="tiktok-video"]')).toHaveCount(0);
  await expect(page.locator('[data-format-id="custom"]')).toHaveCount(0);
  await page.getByRole('button', { name: 'Create (4)', exact: true }).click();

  await expect(page.locator('[data-format-card]')).toHaveCount(4);
  const createdImageIds = await page.locator('[data-format-card]')
    .evaluateAll((elements) => elements.map((element) => element.getAttribute('data-format-id')));
  expect(createdImageIds).toEqual(['linkedin-post', 'ig-story', 'ig-post', 'x-post']);
  await page.getByRole('button', { name: 'Save (Ctrl+S)', exact: true }).click();
  await expect.poll(() => state.designCreates.at(-1)?.map((output) => output.formatId)).toEqual([
    'linkedin-post',
    'ig-story',
    'ig-post',
    'x-post',
  ]);
  expect(state.designCreates.at(-1)?.map((output) => [output.width, output.height])).toEqual([
    [1200, 627],
    [1080, 1920],
    [1080, 1080],
    [1200, 675],
  ]);

  await page.goto('/media/designer');
  await page.getByRole('button', { name: /New Video Video design/ }).click();
  await expect(page.locator('[data-format-id="tiktok-video"]')).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Create (1)', exact: true }).click();
  await expect(page.locator('[data-format-card]')).toHaveCount(1);
  await expect(page.locator('[data-format-card]')).toHaveAttribute('data-format-id', 'tiktok-video');
  await page.getByRole('button', { name: 'Save (Ctrl+S)', exact: true }).click();
  await expect.poll(() => state.designCreates.at(-1)?.map((output) => output.formatId)).toEqual(['tiktok-video']);
  expect(state.brands.find((candidate) => candidate.id === 'brand-a')!.preferredFormats).toEqual([...initialPreferences, 'x-post']);
});
