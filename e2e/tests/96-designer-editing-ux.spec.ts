import { test, expect, type Page, type Route, type Locator } from '@playwright/test';

const DESIGN_ID = 'designer-editing-ux-e2e';

const PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL9WQAAAABJRU5ErkJggg==';
const LIBRARY_IMAGE_URL = '/mock-export/library.png';
const STOCK_IMAGE_URL = '/mock-export/stock.png';

const initialDoc = {
  version: 13,
  mode: 'image',
  outputs: [{
    id: 'editing-output',
    width: 400,
    height: 400,
    background: '#ffffff',
    children: [{
      id: 'body-copy',
      type: 'text',
      text: 'Hello world',
      x: 40,
      y: 40,
      width: 300,
      height: 40,
      rotation: 0,
      opacity: 1,
      locked: false,
      hidden: false,
      fontFamily: 'Arial',
      fontSize: 32,
      fill: '#111111',
    }, {
      id: 'drop-target',
      type: 'image',
      src: PNG_DATA_URL,
      fileId: 'old-image-file',
      x: 40,
      y: 200,
      width: 160,
      height: 120,
      rotation: 0,
      opacity: 1,
      locked: false,
      hidden: false,
      naturalWidth: 1,
      naturalHeight: 1,
      crop: { x: 0, y: 0, width: 1, height: 1 },
      fitMode: 'cover',
      focalPoint: { x: 0.25, y: 0.75 },
    }],
  }],
};

const longLayersDoc: any = structuredClone(initialDoc);
longLayersDoc.outputs[0].children[1].maskSrc = PNG_DATA_URL;
longLayersDoc.outputs[0].children.push(
  ...Array.from({ length: 36 }, (_, index) => ({
    id: `long-${String(index + 1).padStart(2, '0')}`,
    name: `Layer ${String(index + 1).padStart(2, '0')}`,
    type: 'shape', shape: 'rect', fill: '#2B5CD3',
    x: 20 + (index % 6) * 50, y: 20 + (index % 6) * 50, width: 30, height: 30,
    rotation: 0, opacity: 1, locked: false, hidden: false,
  })),
  {
    id: 'locked-logo', name: 'Locked logo', type: 'shape', shape: 'rect', fill: '#2B5CD3',
    x: 300, y: 300, width: 60, height: 60, rotation: 0, opacity: 1, locked: true, hidden: false,
  }
);

const initialVideoDoc = {
  version: 13,
  mode: 'video',
  outputs: [{
    id: 'editing-video-output',
    width: 400,
    height: 400,
    durationMs: 5000,
    tracks: [{
      id: 'video-track',
      type: 'video',
      clips: [{
        id: 'video-clip', startMs: 0, endMs: 5000, src: '/video.mp4', mediaType: 'video',
        x: 220, y: 40, width: 140, height: 100, opacity: 1,
      }],
    }, {
      id: 'image-track',
      type: 'image',
      clips: [{
        id: 'still-clip', startMs: 0, endMs: 5000, src: PNG_DATA_URL, mediaType: 'image',
        fileId: 'old-still-file', x: 40, y: 200, width: 160, height: 120, opacity: 1,
        naturalWidth: 1, naturalHeight: 1,
        crop: { x: 0, y: 0, width: 1, height: 1 }, fitMode: 'cover', focalPoint: { x: 0.25, y: 0.75 },
      }],
    }],
  }],
};

const VIDEO_DESIGN_ID = 'designer-edit-as-video-e2e';
const editAsVideoSourceDoc = {
  version: 14,
  mode: 'image',
  outputs: [{
    id: 'burger-square', formatId: 'custom-square', name: 'Burger Square', width: 400, height: 400,
    background: '#ffffff',
    children: [
      { id: 'burger-bg', type: 'shape', shape: 'rect', fill: '#fff3d6', x: 0, y: 0, width: 400, height: 400, rotation: 0, opacity: 1, locked: false, hidden: false },
      { id: 'burger-photo', type: 'image', src: PNG_DATA_URL, x: 70, y: 50, width: 260, height: 180, rotation: 0, opacity: 1, locked: false, hidden: false },
      { id: 'burger-icon', type: 'icon', src: PNG_DATA_URL, x: 20, y: 20, width: 32, height: 32, rotation: 0, opacity: 1, locked: false, hidden: false },
      { id: 'burger-copy', type: 'text', text: 'BURGER NIGHT', x: 40, y: 260, width: 320, height: 60, rotation: 0, opacity: 1, locked: false, hidden: false, fontFamily: 'Arial', fontSize: 32 },
      { id: 'burger-hidden', type: 'text', text: 'Hidden note', x: 40, y: 330, width: 200, height: 30, rotation: 0, opacity: 1, locked: false, hidden: true },
    ],
    pages: [{ id: 'burger-page-two', name: 'Details', children: [{
      id: 'burger-details', type: 'text', text: 'Friday at 7', x: 50, y: 160, width: 300, height: 60,
      rotation: 0, opacity: 1, locked: false, hidden: false, fontFamily: 'Arial', fontSize: 28,
    }] }],
  }, {
    id: 'burger-wide', formatId: 'custom-wide', name: 'Burger Wide', width: 600, height: 400,
    background: '#fff3d6',
    children: [{ id: 'burger-wide-copy', type: 'text', text: 'BURGER NIGHT', x: 40, y: 160, width: 500, height: 60,
      rotation: 0, opacity: 1, locked: false, hidden: false, fontFamily: 'Arial', fontSize: 36 }],
  }],
};
const editAsVideoConvertedDoc = {
  version: 14,
  mode: 'video',
  outputs: [{
    id: 'burger-square', formatId: 'custom-square', name: 'Burger Square', width: 400, height: 400,
    fps: 30, durationMs: 4000, bg: { type: 'color', color: '#fff3d6' },
    markers: [{ id: 'scene-1', tMs: 0, name: 'Page 1' }, { id: 'scene-2', tMs: 2000, name: 'Details' }],
    tracks: [
      { id: 'burger-image-track', type: 'image', clips: [{ id: 'burger-photo-clip', originId: 'burger-photo', startMs: 0, endMs: 2000, src: PNG_DATA_URL, x: 70, y: 50, width: 260, height: 180 }] },
      { id: 'burger-raster-track', type: 'raster', clips: [{ id: 'burger-icon-clip', originId: 'burger-icon', startMs: 0, endMs: 2000, src: PNG_DATA_URL, fileId: 'internal-icon', x: 0, y: 0, width: 400, height: 400 }] },
      { id: 'burger-text-track', type: 'text', clips: [
        { id: 'burger-copy-clip', originId: 'burger-copy', startMs: 0, endMs: 2000, text: 'BURGER NIGHT', x: 40, y: 260, width: 320, height: 60, fontFamily: 'Arial', fontSize: 32 },
        { id: 'burger-details-clip', startMs: 2000, endMs: 4000, text: 'Friday at 7', x: 50, y: 160, width: 300, height: 60, fontFamily: 'Arial', fontSize: 28 },
      ] },
      { id: 'burger-hidden-track', type: 'text', hidden: true, clips: [{ id: 'burger-hidden-clip', originId: 'burger-hidden', startMs: 0, endMs: 2000, text: 'Hidden note', x: 40, y: 330, width: 200, height: 30 }] },
    ],
  }, {
    id: 'burger-wide', formatId: 'custom-wide', name: 'Burger Wide', width: 600, height: 400,
    fps: 30, durationMs: 2000, bg: { type: 'color', color: '#fff3d6' },
    markers: [{ id: 'wide-scene-1', tMs: 0, name: 'Page 1' }],
    tracks: [{ id: 'burger-wide-text-track', type: 'text', clips: [{ id: 'burger-wide-copy-clip', originId: 'burger-wide-copy', startMs: 0, endMs: 2000, text: 'BURGER NIGHT', x: 40, y: 160, width: 500, height: 60, fontFamily: 'Arial', fontSize: 36 }] }],
  }],
};
const galleryDesigns = [
  ...Array.from({ length: 25 }, (_, index) => ({
    id: `gallery-design-${index + 1}`,
    name: `Gallery design ${String(index + 1).padStart(2, '0')}`,
    createdAt: new Date(Date.UTC(2026, 0, 25 - index)).toISOString(),
    updatedAt: new Date(Date.UTC(2026, 0, 25 - index)).toISOString(),
    previewUrl: PNG_DATA_URL,
    mode: 'image',
  })),
  {
    id: 'gallery-design-unloaded', name: 'R&D launch', createdAt: '2020-01-01T00:00:00.000Z',
    updatedAt: '2020-01-01T00:00:00.000Z', previewUrl: null, previewDataUrl: null, mode: 'image',
  },
];

const galleryTemplates = [
  ...Array.from({ length: 25 }, (_, index) => ({
    id: `gallery-template-${index + 1}`,
    name: index === 0 ? 'Christmas party invitation' : `Gallery template ${String(index + 1).padStart(2, '0')}`,
    category: 'Social', isSystem: false, folderId: null, brandProfileId: null,
    doc: { mode: 'image' }, thumbnail: PNG_DATA_URL, createdAt: new Date(Date.UTC(2026, 0, 25 - index)).toISOString(),
  })),
  {
    id: 'gallery-template-unloaded', name: 'Unloaded launch', category: 'instagram-post', isSystem: false,
    folderId: null, brandProfileId: null, doc: { mode: 'image' }, thumbnail: null,
    createdAt: '2020-01-01T00:00:00.000Z',
  },
];

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

// `catalog` selects which design/template fixtures back the shared list endpoints:
// the paged gallery fixtures, or the single source design/template that the
// Bulk Create flows open by name.
async function installMocks(
  page: Page,
  doc: any = initialDoc,
  { catalog = 'gallery' }: { catalog?: 'gallery' | 'bulk' } = {},
) {
  if (process.env.E2E_SKIP_AUTH_SETUP === '1') {
    await page.context().addCookies([{
      name: 'auth',
      value: 'mocked-designer-e2e',
      url: `${process.env.E2E_BASE || 'http://localhost:4201'}/`,
    }]);
  }
  // The release guided tour auto-starts on the Designer start screen and
  // covers the template grid; these cases exercise the editor, not the tour.
  await page.addInitScript(() => {
    localStorage.setItem('guided_tours_v1:e2e-user', JSON.stringify({ disabled: true, seen: [] }));
  });
  const state = {
    doc: structuredClone(doc),
    videoDoc: null as any,
    videoName: 'Editing UX — Video',
    conversionCalls: [] as Array<{ pageDurationMs: number; idempotencyKey?: string }>,
    videoSaveDocs: [] as unknown[],
    suggestionCalls: 0,
    saveDocs: [] as unknown[],
    renderDocs: [] as unknown[],
    generationCalls: 0,
    uploads: 0,
    deletedFiles: [] as string[],
    usageEvents: [] as Array<{ fileId: string; action: string; actionId: string }>,
    uploadPath: PNG_DATA_URL,
    uploadRecords: [] as Array<{ id: string; name: string; internal: string | null; path: string }>,
    libraryFiles: [] as Array<Record<string, unknown>>,
    mediaOperations: {} as Record<string, { available: boolean }>,
    inpaintCalls: [] as Array<Record<string, unknown>>,
    recentDesignIds: [] as string[],
    recentTemplateIds: [] as string[],
    templateRequests: [] as string[],
    bulkRequests: [] as any[],
    batchStarted: false,
    designCreates: 0,
    versions: [] as Array<Record<string, any>>,
    versionCreates: [] as Array<Record<string, unknown>>,
    restoreCalls: [] as string[],
    failNextVersionCreate: false,
    designName: 'Editing UX',
    designFolder: null as { id: string; name: string } | null,
    folderOptions: [] as Array<Record<string, unknown>>,
    saveDelayMs: 0,
    createdDesigns: [] as any[],
    designSaveFailures: 0,
  };
  const templateDoc = structuredClone(initialDoc);
  templateDoc.outputs[0].children[1].name = 'Product hero';
  templateDoc.outputs[0].children[1].id = 'template-image-internal';
  await page.route('**/*', async (route) => {
    const request = route.request();
    const method = request.method();
    const url = new URL(request.url());
    const rawPathname = url.pathname;
    const pathname = rawPathname.startsWith('/api/') ? rawPathname.slice(4) : rawPathname;

    if (url.hostname.endsWith('.ingest.us.sentry.io')) return json(route, {});
    if (url.hostname === 'www.gravatar.com') return route.fulfill({ status: 204 });
    if (method === 'GET' && pathname === '/user/self') {
      return json(route, {
        id: 'e2e-user', email: 'qa@example.test', orgId: 'e2e-org', role: 'owner',
        tier: 'TEAM', isSuperAdmin: true, activated: true, setupCompleted: true, profile: {},
      });
    }
    if (method === 'GET' && pathname === '/settings/roles/me') {
      return json(route, { role: 'owner', permissions: [], isSuperAdmin: true });
    }
    if (method === 'GET' && pathname === '/user/organizations') {
      return json(route, [{ id: 'e2e-org', name: 'E2E Org', users: [{ disabled: false }] }]);
    }
    if (method === 'GET' && pathname === '/files/folders') {
      return json(route, state.folderOptions);
    }
    if (method === 'GET' && ['/announcements', '/notifications', '/integrations/list', '/brands', '/media/fonts'].includes(pathname)) {
      return json(route, []);
    }
    if (method === 'GET' && ['/settings/media/config', '/settings/ai/config', '/settings/storage', '/files/limits'].includes(pathname)) {
      return json(route, {});
    }
    if (method === 'POST' && /^\/files\/[^/]+\/usage$/.test(pathname)) {
      const body = request.postDataJSON() as { action: string; actionId: string };
      state.usageEvents.push({ fileId: pathname.split('/')[2], ...body });
      return json(route, { success: true, recorded: true });
    }
    if (method === 'GET' && pathname === '/media/tools/status') {
      return json(route, { operations: state.mediaOperations, tools: { 'text-to-image': { available: true } } });
    }
    // Navigating to the Files page is a document request for the same path;
    // only the in-app list fetch is mocked so the page itself still loads.
    // Tests that never upload see the single library fixture the pickers expect.
    if (method === 'GET' && pathname === '/files' && request.resourceType() !== 'document') {
      const search = url.searchParams.get('search')?.toLowerCase() || '';
      const availableFiles = state.libraryFiles.length > 0 ? state.libraryFiles : [{
        id: 'library-image-file', name: 'library-image.png', originalName: 'library-image.png',
        path: LIBRARY_IMAGE_URL, thumbnail: PNG_DATA_URL, alt: null, thumbnailTimestamp: null,
        fileSize: 100, type: 'image', tags: null, description: null, folderId: null,
        createdAt: '2026-11-19T00:00:00.000Z', metadata: { dimensions: { width: 1, height: 1 } },
      }];
      const results = availableFiles.filter((file) =>
        !search || String(file.originalName || file.name).toLowerCase().includes(search));
      return json(route, { pages: 1, results, total: results.length, page: 1, limit: 24 });
    }
    if (method === 'GET' && pathname === '/files/search') {
      const search = String(url.searchParams.get('q') || '').toLowerCase();
      return json(route, state.libraryFiles.filter((file) =>
        String(file.originalName || file.name).toLowerCase().includes(search)));
    }
    if (method === 'GET' && pathname === '/media/stock/photos') {
      return json(route, {
        results: [{
          id: 'picker-stock', url: STOCK_IMAGE_URL, thumbUrl: PNG_DATA_URL,
          description: 'Picker stock photo', author: 'QA', authorUrl: 'https://example.test/author',
          sourceUrl: 'https://example.test/photo', width: 1, height: 1, source: 'unsplash',
        }],
        configured: true,
      });
    }
    if (method === 'DELETE' && pathname.startsWith('/files/')) {
      state.deletedFiles.push(pathname.slice('/files/'.length));
      return json(route, {});
    }
    if (catalog === 'gallery' && method === 'GET' && pathname === '/media/designs') {
      const query = (url.searchParams.get('query') || '').toLowerCase();
      const sort = url.searchParams.get('sort') || 'newest';
      const allDesigns = [...state.createdDesigns, ...galleryDesigns];
      const filtered = allDesigns.filter((design) => !query || design.name.toLowerCase().includes(query));
      const ordered = [...filtered].sort((a, b) => {
        if (sort === 'name') return a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id.localeCompare(b.id);
        if (sort === 'recent') {
          const recent = state.recentDesignIds.indexOf(a.id) - state.recentDesignIds.indexOf(b.id);
          if (state.recentDesignIds.includes(a.id) || state.recentDesignIds.includes(b.id)) {
            if (!state.recentDesignIds.includes(a.id)) return 1;
            if (!state.recentDesignIds.includes(b.id)) return -1;
            return recent;
          }
        }
        return b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id);
      });
      const pageNumber = Number(url.searchParams.get('page')) || 1;
      const limit = Number(url.searchParams.get('limit')) || 24;
      const start = (pageNumber - 1) * limit;
      return json(route, { designs: ordered.slice(start, start + limit), total: ordered.length, page: pageNumber, limit });
    }
    if (method === 'GET' && pathname === '/media/design-templates/folders') return json(route, []);
    if (catalog === 'gallery' && method === 'GET' && pathname === '/media/design-templates') {
      state.templateRequests.push(`${pathname}${url.search}`);
      const query = (url.searchParams.get('query') || '').toLowerCase();
      const category = url.searchParams.get('category');
      const sort = url.searchParams.get('sort') || 'newest';
      const filtered = galleryTemplates.filter((template) => {
        const searchable = `${template.name} ${template.category} ${template.category === 'instagram-post' ? 'ig post instagram post' : ''}`.toLowerCase();
        return (!query || searchable.includes(query)) &&
          (!category || (category === 'ig-post' ? template.category === 'instagram-post' : template.category.toLowerCase() === category)) &&
          (url.searchParams.get('folderId') !== 'none' || !template.folderId);
      });
      const ordered = [...filtered].sort((a, b) => {
        if (sort === 'name') return a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id.localeCompare(b.id);
        if (sort === 'recent') {
          const aIndex = state.recentTemplateIds.indexOf(a.id);
          const bIndex = state.recentTemplateIds.indexOf(b.id);
          if (aIndex >= 0 || bIndex >= 0) {
            if (aIndex < 0) return 1;
            if (bIndex < 0) return -1;
            return aIndex - bIndex;
          }
        }
        return b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id);
      });
      const pageNumber = Number(url.searchParams.get('page')) || 1;
      const limit = Number(url.searchParams.get('limit')) || 24;
      const start = (pageNumber - 1) * limit;
      return json(route, {
        templates: ordered.slice(start, start + limit), total: ordered.length, page: pageNumber, limit,
        categories: [{ key: 'social', label: 'Social' }, { key: 'ig-post', label: 'IG Post' }], unfiledCount: galleryTemplates.length,
      });
    }
    if (method === 'GET' && /^\/media\/designs\/gallery-design-/.test(pathname)) {
      const id = pathname.split('/').pop()!;
      state.recentDesignIds = [id, ...state.recentDesignIds.filter((entry) => entry !== id)];
      const design = [...state.createdDesigns, ...galleryDesigns].find((entry) => entry.id === id)!;
      return json(route, { id, name: design.name, doc: design.doc || initialDoc });
    }
    if (method === 'GET' && /^\/media\/design-templates\/gallery-template-/.test(pathname)) {
      const id = pathname.split('/').pop()!;
      return json(route, {
        ...galleryTemplates.find((entry) => entry.id === id)!,
        doc: structuredClone(initialDoc),
      });
    }
    if (catalog === 'gallery' && method === 'POST' && pathname === '/media/designs') {
      const body = request.postDataJSON() as { name: string; doc: unknown; sourceTemplateId?: string };
      state.designCreates++;
      state.createdDesigns.unshift({
        id: 'gallery-design-created', name: body.name, doc: body.doc, mode: 'image',
        createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', previewUrl: PNG_DATA_URL,
      });
      if (body.sourceTemplateId) {
        state.recentTemplateIds = [body.sourceTemplateId, ...state.recentTemplateIds.filter((id) => id !== body.sourceTemplateId)];
      }
      return json(route, { id: 'gallery-design-created', name: body.name, doc: body.doc }, 201);
    }
    if (method === 'GET' && pathname === '/media/designs/batches') {
      return json(route, {
        batches: state.batchStarted ? [{
          id: 'batch-1', name: 'Catalog Template', count: 2,
          updatedAt: '2026-11-19T00:00:00.000Z', previewUrl: PNG_DATA_URL,
        }] : [],
        total: state.batchStarted ? 1 : 0,
      });
    }
    if (method === 'GET' && pathname === '/media/designs/batches/batch-1') {
      return json(route, {
        id: 'batch-1', name: 'Catalog Template',
        designs: ['variation-1', 'variation-2'].map((id, index) => ({
          id, name: `Variation ${index + 1}`, doc: templateDoc, mode: 'image',
          updatedAt: '2026-11-19T00:00:00.000Z', previewUrl: PNG_DATA_URL,
          batchId: 'batch-1', batch: { id: 'batch-1', name: 'Catalog Template' },
        })),
      });
    }
    if (method === 'GET' && pathname === '/media/designs') {
      const group = new URL(request.url()).searchParams.get('group');
      const variations = state.batchStarted && group !== 'root'
        ? ['variation-1', 'variation-2'].map((id, index) => ({
            id, name: `Variation ${index + 1}`, mode: 'image',
            updatedAt: '2026-11-19T00:00:00.000Z', previewUrl: PNG_DATA_URL,
          }))
        : [];
      const designs = [{ id: DESIGN_ID, name: state.designName, doc: state.doc, mode: 'image', updatedAt: '2026-11-19T00:00:00.000Z', previewUrl: PNG_DATA_URL }, ...variations];
      return json(route, { designs, total: designs.length });
    }
    if (method === 'GET' && pathname === '/media/design-templates') {
      return json(route, {
        templates: [{ id: 'template-1', name: 'Catalog Template', doc: { mode: 'image' }, isSystem: true, category: 'Catalog', thumbnail: PNG_DATA_URL }],
        total: 1, page: 1, limit: 24,
      });
    }
    if (method === 'GET' && pathname === '/media/design-templates/template-1') {
      return json(route, { id: 'template-1', name: 'Catalog Template', doc: templateDoc, isSystem: true });
    }
    if (method === 'POST' && pathname === '/media/designs/bulk-generate') {
      return json(route, { images: [PNG_DATA_URL] });
    }
    if (method === 'POST' && pathname === '/media/designs/bulk-create') {
      state.bulkRequests.push(request.postDataJSON());
      state.batchStarted = true;
      return json(route, { id: 'bulk-job-1', status: 'pending', batchId: 'batch-1' }, 201);
    }
    if (method === 'GET' && pathname === '/media/designs/bulk-create/bulk-job-1') {
      return json(route, {
        id: 'bulk-job-1', status: 'completed', batchId: 'batch-1', artifactUrl: '/uploads/bulk.zip',
        results: [1, 2].map((row) => ({ row, designId: `variation-${row}`, fileIds: [`file-${row}`] })),
      });
    }
    if (method === 'GET' && ['/media/designs/variation-1', '/media/designs/variation-2'].includes(pathname)) {
      const index = pathname.endsWith('1') ? 1 : 2;
      return json(route, {
        id: `variation-${index}`, name: `Variation ${index}`, doc: templateDoc,
        batchId: 'batch-1', batch: { id: 'batch-1', name: 'Catalog Template' },
      });
    }
    if (method === 'PUT' && pathname.startsWith('/media/designs/variation-')) {
      return json(route, request.postDataJSON());
    }
    if (method === 'POST' && pathname === '/media/designs') {
      state.designCreates++;
      const body = request.postDataJSON() as { doc?: typeof state.doc; name?: string };
      if (body.doc) state.doc = body.doc;
      return json(route, { ...body, id: DESIGN_ID, name: body.name || 'Untitled Design', doc: state.doc }, 201);
    }
    if (method === 'GET' && pathname === `/media/designs/${DESIGN_ID}`) {
      return json(route, {
        id: DESIGN_ID, name: state.designName, doc: state.doc,
        folder: state.designFolder, updatedAt: '2026-11-19T00:00:00.000Z',
      });
    }
    if (method === 'PUT' && pathname === `/media/designs/${DESIGN_ID}`) {
      if (state.designSaveFailures > 0) {
        state.designSaveFailures--;
        return json(route, { message: 'Injected save failure' }, 500);
      }
      const body = request.postDataJSON() as {
        name?: string; doc?: typeof state.doc; folderId?: string | null;
      };
      if (state.saveDelayMs) await new Promise((resolve) => setTimeout(resolve, state.saveDelayMs));
      if (body.name !== undefined) state.designName = body.name;
      if (body.folderId !== undefined) {
        const folder = state.folderOptions.find((entry) => entry.id === body.folderId);
        state.designFolder = folder ? { id: String(folder.id), name: String(folder.name) } : null;
      }
      if (body.doc) {
        state.saveDocs.push(body.doc);
        state.doc = body.doc;
      }
      return json(route, {
        id: DESIGN_ID, name: state.designName, doc: state.doc,
        folder: state.designFolder, updatedAt: new Date().toISOString(),
      });
    }
    if (method === 'GET' && pathname === `/media/designs/${DESIGN_ID}/versions`) {
      return json(route, state.versions.map(({ doc: _doc, ...metadata }) => metadata));
    }
    if (method === 'POST' && pathname === `/media/designs/${DESIGN_ID}/versions`) {
      if (state.failNextVersionCreate) {
        state.failNextVersionCreate = false;
        return json(route, { message: 'Mock version create failure' }, 500);
      }
      const body = request.postDataJSON() as { name?: string };
      state.versionCreates.push(body);
      const savedVersion = {
        id: `version-${state.versions.length + 1}`,
        name: body.name || null,
        auto: false,
        width: state.doc.outputs[0]?.width || 400,
        height: state.doc.outputs[0]?.height || 400,
        previewDataUrl: PNG_DATA_URL,
        createdAt: '2026-12-07T12:00:00.000Z',
        doc: structuredClone(state.doc),
      };
      state.versions.unshift(savedVersion);
      const { doc: _doc, ...metadata } = savedVersion;
      return json(route, metadata, 201);
    }
    const restoreMatch = pathname.match(new RegExp(`^/media/designs/${DESIGN_ID}/versions/([^/]+)/restore$`));
    if (method === 'POST' && restoreMatch) {
      const versionId = restoreMatch[1];
      const selected = state.versions.find((item) => item.id === versionId);
      if (!selected) return json(route, { message: 'Version not found' }, 404);
      state.restoreCalls.push(versionId);
      state.versions.unshift({
        id: `auto-${state.restoreCalls.length}`,
        name: null,
        auto: true,
        width: state.doc.outputs[0]?.width || 400,
        height: state.doc.outputs[0]?.height || 400,
        previewDataUrl: PNG_DATA_URL,
        createdAt: '2026-12-07T12:01:00.000Z',
        doc: structuredClone(state.doc),
      });
      state.doc = structuredClone(selected.doc);
      return json(route, { id: DESIGN_ID, name: 'Editing UX', doc: state.doc });
    }
    if (method === 'POST' && pathname === `/media/designs/${DESIGN_ID}/convert-to-video`) {
      const body = request.postDataJSON() as { pageDurationMs: number };
      state.conversionCalls.push({
        pageDurationMs: body.pageDurationMs,
        idempotencyKey: request.headers()['x-idempotency-key'],
      });
      state.videoDoc = structuredClone(editAsVideoConvertedDoc);
      return json(route, {
        design: { id: VIDEO_DESIGN_ID, name: state.videoName, doc: state.videoDoc },
        summary: {
          outputs: [
            {
              outputId: 'burger-square', name: 'Burger Square', pageCount: 2,
              pageDurationMs: 2000, durationMs: 4000, hiddenLayerCount: 1,
              fallbacks: [{ outputId: 'burger-square', pageNumber: 0, sourceIds: ['burger-icon'], sourceTypes: ['icon'], reason: 'icon layers have no editable clip counterpart' }],
            },
            {
              outputId: 'burger-wide', name: 'Burger Wide', pageCount: 1,
              pageDurationMs: 2000, durationMs: 2000, hiddenLayerCount: 0, fallbacks: [],
            },
          ],
          totalPages: 3,
          totalFallbacks: 1,
        },
      }, 201);
    }
    if (method === 'GET' && pathname === `/media/designs/${VIDEO_DESIGN_ID}`) {
      return state.videoDoc
        ? json(route, { id: VIDEO_DESIGN_ID, name: state.videoName, doc: state.videoDoc })
        : json(route, { message: 'Video design not created' }, 404);
    }
    if (method === 'PUT' && pathname === `/media/designs/${VIDEO_DESIGN_ID}`) {
      const body = request.postDataJSON() as { doc?: any; name?: string };
      if (body.doc) {
        state.videoDoc = body.doc;
        state.videoSaveDocs.push(body.doc);
      }
      if (body.name) state.videoName = body.name;
      return json(route, { id: VIDEO_DESIGN_ID, name: state.videoName, doc: state.videoDoc });
    }
    if (method === 'GET' && pathname === `/media/designs/${VIDEO_DESIGN_ID}/versions`) {
      return json(route, []);
    }
    if (method === 'POST' && pathname === '/media/designs/render') {
      const body = request.postDataJSON() as { doc?: unknown };
      state.renderDocs.push(body.doc);
      return route.fulfill({
        status: 200,
        contentType: 'image/png',
        body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL9WQAAAABJRU5ErkJggg==', 'base64'),
      });
    }
    if (method === 'POST' && ['/files/upload-simple', '/files/upload-server'].includes(pathname)) {
      const multipart = request.postDataBuffer()?.toString('latin1') || '';
      const internal = multipart.match(/name="internal"\r\n\r\n([^\r]+)/)?.[1] || null;
      const name = multipart.match(/name="file"; filename="([^"]+)"/)?.[1] || `upload-${state.uploads + 1}`;
      if (internal === 'design-preview') {
        state.uploadRecords.push({ id: 'design-preview-file', name, internal, path: PNG_DATA_URL });
        return json(route, { id: 'design-preview-file', path: PNG_DATA_URL }, 201);
      }
      state.uploads++;
      const id = `dropped-file-${state.uploads}`;
      state.uploadRecords.push({ id, name, internal, path: state.uploadPath });
      if (!internal) {
        state.libraryFiles.push({
          id, name, originalName: name, path: state.uploadPath, type: 'image',
          fileSize: 128, createdAt: '2026-11-18T00:00:00.000Z', folderId: null,
        });
      }
      return json(route, { id, path: state.uploadPath });
    }
    if (method === 'POST' && pathname === '/media/inpaint') {
      const body = request.postDataJSON() as Record<string, unknown>;
      state.inpaintCalls.push(body);
      return json(route, { url: PNG_DATA_URL });
    }
    if (method === 'POST' && pathname === '/user/preferred-language') {
      return json(route, {});
    }
    if (method === 'POST' && pathname === '/media/generate-image-with-prompt') {
      state.generationCalls++;
      return json(route, {
        id: 'paid-generation', path: PNG_DATA_URL, name: 'Paid generation result',
      });
    }
    if (method === 'GET' && ['/mock-export/editing.png', LIBRARY_IMAGE_URL, STOCK_IMAGE_URL].includes(pathname)) {
      return route.fulfill({
        status: 200,
        contentType: 'image/png',
        body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL9WQAAAABJRU5ErkJggg==', 'base64'),
      });
    }
    if (method === 'POST' && pathname === '/media/designer-assistant/suggestions') {
      state.suggestionCalls++;
      return json(route, {
        suggestions: [{
          category: 'color',
          title: 'Use the saved accent',
          rationale: 'This suggestion must survive deselection.',
          style: { fill: '#123456' },
        }],
      });
    }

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
        method,
        headers,
        body: request.postDataBuffer() ?? undefined,
      });
      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        if (!['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(key)) {
          responseHeaders[key] = value;
        }
      });
      return route.fulfill({
        status: response.status,
        headers: responseHeaders,
        body: Buffer.from(await response.arrayBuffer()),
      });
    }

    if (url.origin === 'https://api.postmill.ai') {
      return method === 'GET' ? json(route, {}) : json(route, { message: 'Unexpected API mutation blocked' }, 503);
    }
    return route.continue();
  });
  return state;
}

async function openDesigner(page: Page) {
  await page.goto(`/media/designer?designId=${DESIGN_ID}`);
  await expect(page.getByRole('textbox', { name: 'Design name' })).toHaveValue('Editing UX', { timeout: 60_000 });
  await expect(page.locator('.konva-stage').first()).toBeVisible({ timeout: 60_000 });
}

type WorkspaceTabName = 'Inspector' | 'Layers' | 'Elements' | 'Brand' | 'AI';

async function selectWorkspaceTab(page: Page, name: WorkspaceTabName) {
  const tab = page.getByRole('tab', { name, exact: true });
  if (await tab.isVisible()) {
    await tab.click();
    return;
  }
  await page.getByRole('button', { name: 'Workspace panels', exact: true }).click();
  await page.getByRole('menu').getByRole('menuitem', { name, exact: true }).click();
}

async function editText(page: Page) {
  const stage = page.locator('.konva-stage').first();
  const box = await stage.boundingBox();
  if (!box) throw new Error('Canvas has no bounding box');
  const scale = Math.min(box.width / 400, box.height / 400) * 0.85;
  const outputX = (box.width - 400 * scale) / 2;
  const outputY = (box.height - 400 * scale) / 2;
  await stage.dblclick({ position: { x: outputX + 100 * scale, y: outputY + 60 * scale } });
  await expect(page.locator('[data-text-editor-id="body-copy"]')).toBeVisible();
}

async function selectDesignFormat(page: Page, id: string) {
  const tab = page.locator(`[data-format-select="${id}"]`);
  await expect(tab).toBeVisible();
  await expect(tab).toBeEnabled();
  // The format bar is painted from the design that is still being fetched, and
  // the tabs can be replaced under the pointer while the canvas performs its
  // first fit. A click in that window never reaches the button, and an
  // unbounded inner assertion would burn the whole toPass budget on that one
  // attempt. Bound both the click and the selection assertion so toPass can
  // re-issue the click until the bar actually reflects the choice.
  await expect(async () => {
    await tab.click({ timeout: 3_000 });
    await expect(tab).toHaveAttribute('aria-current', 'true', { timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
}

/**
 * The canvas auto-fits after the design loads and after any chrome change that
 * resizes the stage. Screen coordinates for a gesture are only meaningful once
 * that fit has caught up, and every point in one gesture must come from the
 * same stage box — measuring again mid-gesture can mix two coordinate spaces.
 *
 * Collapsing a tool-options panel grows `.designer-canvas-container` at once,
 * but the stage only resizes later: ResizeObserver → `setStageSize` → resize
 * refit → `fitToScreen`. Until that chain runs, the old stage box and the old
 * zoom readout still agree with each other, so a plain "readout matches the
 * stage box" poll can pass against the pre-collapse layout. Measure the
 * container the fit actually uses (`offsetWidth`/`offsetHeight`) and require
 * both the stage box to reach it and the readout to equal the fit for it;
 * only then map points through the stage box.
 */
async function fittedCanvas(page: Page) {
  const stage = page.locator('.konva-stage').first();
  const container = page.locator('.designer-canvas-container').first();
  const zoomReadout = page.locator('[data-testid="canvas-zoom-controls"] span[aria-live="polite"]');
  await expect.poll(async () => {
    const stageBox = await stage.boundingBox();
    if (!stageBox) return false;
    const size = await container.evaluate((el) => {
      const element = el as HTMLElement;
      return { width: element.offsetWidth, height: element.offsetHeight };
    });
    if (!size.width || !size.height) return false;
    // The stage width/height props are the container's offset size; a stale
    // `stageSize` leaves the stage box smaller than the container after a
    // collapse, even though the old readout still matches the old box.
    if (Math.abs(stageBox.width - size.width) > 1) return false;
    if (Math.abs(stageBox.height - size.height) > 1) return false;
    const scale = Math.min(size.width / 400, size.height / 400) * 0.85;
    return (await zoomReadout.innerText()).trim() === `${Math.round(scale * 100)}%`;
  }, { timeout: 15_000 }).toBe(true);
  const box = await stage.boundingBox();
  if (!box) throw new Error('Canvas has no bounding box');
  const scale = Math.min(box.width / 400, box.height / 400) * 0.85;
  return {
    point: (x: number, y: number) => ({
      x: box.x + (box.width - 400 * scale) / 2 + x * scale,
      y: box.y + (box.height - 400 * scale) / 2 + y * scale,
    }),
  };
}

async function selectBodyCopy(page: Page) {
  await page.getByRole('tab', { name: 'Layers', exact: true }).click();
  const row = page.locator('[data-element-id="body-copy"]');
  await expect(row).toBeVisible();
  await row.click();
  await page.getByRole('tab', { name: 'Inspector', exact: true }).click();
  await page.getByRole('tab', { name: 'Text', exact: true }).click();
  await expect(page.getByText('Text Styles', { exact: true })).toBeVisible();
}

async function editBodyCopyWithPointer(page: Page) {
  const layersPanel = page.getByRole('dialog', { name: 'Layers', exact: true });
  if (await layersPanel.count()) {
    await layersPanel.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(layersPanel).toHaveCount(0);
  }
  await page.getByRole('menuitem', { name: 'View', exact: true }).click();
  await page.getByRole('menuitem', { name: /Fit to Screen/ }).click();
  const stage = page.locator('.konva-stage').first();
  const box = await stage.boundingBox();
  if (!box) throw new Error('Canvas has no bounding box');
  const scale = Math.min(box.width / 400, box.height / 400) * 0.85;
  const outputX = (box.width - 400 * scale) / 2;
  const outputY = (box.height - 400 * scale) / 2;
  // Deselect on blank canvas. Use the bottom-right corner because the zoom
  // controls sit at the bottom-start and the selection toolbar at the top.
  await stage.click({ position: { x: outputX + 390 * scale, y: outputY + 390 * scale } });
  await stage.dblclick({ position: { x: outputX + 230 * scale, y: outputY + 50 * scale } });
  await expect(page.locator('[data-text-editor-id="body-copy"]')).toBeVisible();
}

const FOCAL_IMAGE_DATA_URL = `data:image/svg+xml;base64,${Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"><rect width="200" height="200" fill="#ff0000"/><rect x="200" width="200" height="200" fill="#0000ff"/></svg>'
).toString('base64')}`;

async function canvasCenterPixel(page: Page) {
  return page.locator('.konva-stage').first().evaluate((stage) => {
    const layers = [...stage.querySelectorAll('canvas')];
    if (!layers.length) return [];
    const composite = document.createElement('canvas');
    composite.width = Math.max(...layers.map((layer) => layer.width));
    composite.height = Math.max(...layers.map((layer) => layer.height));
    const context = composite.getContext('2d')!;
    layers.forEach((layer) => context.drawImage(layer, 0, 0));
    return [...context.getImageData(
      Math.floor(composite.width / 2),
      Math.floor(composite.height / 2),
      1,
      1
    ).data];
  });
}

test('focal editor changes cached canvas crops and preserves per-format settings', async ({ page }) => {
  const focalImage = {
    id: 'focal-image', originId: 'focal-image-origin', name: 'Focal image', type: 'image',
    src: FOCAL_IMAGE_DATA_URL, x: 150, y: 100, width: 100, height: 200,
    naturalWidth: 400, naturalHeight: 200, fitMode: 'cover', focalPoint: { x: 0, y: 0.5 },
    rotation: 0, opacity: 1, locked: false, hidden: false, filters: ['brightness:1.1'],
    styles: [{ type: 'drop-shadow', color: '#000000', opacity: 0.4, distance: 4, angle: 45, size: 4, spread: 0 }],
  };
  const doc = {
    version: 13,
    mode: 'image',
    outputs: [{
      id: 'focal-square', formatId: 'custom-square', name: 'Square', width: 400, height: 400,
      background: '#ffffff', contentLinkGroup: 'focal-linked', children: [focalImage],
    }, {
      id: 'focal-second', formatId: 'custom-second', name: 'Second', width: 400, height: 400,
      background: '#ffffff', contentLinkGroup: 'focal-linked',
      children: [{ ...focalImage, id: 'focal-second-image', focalPoint: { x: 0.25, y: 0.5 } }],
    }],
  };
  const state = await installMocks(page, doc);
  const persist = async () => {
    const before = state.saveDocs.length;
    await page.getByRole('textbox', { name: 'Design name' }).click();
    await page.keyboard.press('Control+s');
    await expect.poll(() => state.saveDocs.length).toBeGreaterThan(before);
    return (state.saveDocs.at(-1) as any).outputs;
  };
  const selectImage = async () => {
    await page.getByRole('tab', { name: 'Layers', exact: true }).click();
    await page.locator('[data-element-id="focal-image"]').click();
    await page.getByRole('tab', { name: 'Inspector', exact: true }).click();
    await expect(page.getByRole('group', { name: 'Focal point preview' })).toBeVisible();
  };

  await openDesigner(page);
  await fitContextMenuCanvas(page);
  await selectImage();
  await expect.poll(() => canvasCenterPixel(page)).toEqual([255, 0, 0, 255]);

  await page.getByRole('button', { name: 'Set focal point: 100%, 50%' }).click();
  await expect.poll(() => canvasCenterPixel(page)).toEqual([0, 0, 255, 255]);
  let outputs = await persist();
  expect(outputs[0].children[0].focalPoint).toEqual({ x: 1, y: 0.5 });
  expect(outputs[1].children[0].focalPoint).toEqual({ x: 0.25, y: 0.5 });
  await expect(page.getByRole('img', { name: 'Second crop preview' }).locator('img')).toHaveAttribute('style', /left:\s*-75%/);

  await page.getByRole('button', { name: 'Undo (Ctrl+Z)', exact: true }).click();
  await selectImage();
  await expect.poll(() => canvasCenterPixel(page)).toEqual([255, 0, 0, 255]);

  const preview = page.getByRole('group', { name: 'Focal point preview' });
  const previewBox = await preview.boundingBox();
  if (!previewBox) throw new Error('Focal preview has no bounding box');
  const finalPointerX = previewBox.x + previewBox.width * 0.8;
  await page.mouse.move(previewBox.x + previewBox.width * 0.2, previewBox.y + previewBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(finalPointerX, previewBox.y + previewBox.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect.poll(() => canvasCenterPixel(page)).toEqual([0, 0, 255, 255]);
  const markerBox = await preview.locator('[data-focal-marker]').boundingBox();
  if (!markerBox) throw new Error('Focal marker has no bounding box');
  expect(Math.abs(markerBox.x + markerBox.width / 2 - finalPointerX)).toBeLessThanOrEqual(2);
  await page.getByRole('button', { name: 'Undo (Ctrl+Z)', exact: true }).click();
  await selectImage();
  await expect.poll(() => canvasCenterPixel(page)).toEqual([255, 0, 0, 255]);
  await expect(page.getByRole('spinbutton', { name: 'Focal X (%)' })).toHaveValue('0');

  const focalX = page.getByRole('spinbutton', { name: 'Focal X (%)' });
  await focalX.fill('80');
  await page.getByText('Focal point', { exact: true }).click();
  await expect.poll(() => canvasCenterPixel(page)).toEqual([0, 0, 255, 255]);

  await preview.dispatchEvent('wheel', {
    deltaY: -100,
    ctrlKey: true,
    clientX: previewBox.x + previewBox.width / 2,
    clientY: previewBox.y + previewBox.height / 2,
  });
  const resetZoom = page.getByRole('button', { name: 'Reset preview zoom' });
  await expect(resetZoom).toHaveText('272%');
  await expect(focalX).toHaveValue('80');
  await resetZoom.click();
  await expect(resetZoom).toHaveText('100%');
  await preview.getByRole('button', { name: 'Zoom in', exact: true }).click();
  await expect(resetZoom).toHaveText('125%');
  await preview.getByRole('button', { name: 'Zoom out', exact: true }).click();
  await expect(resetZoom).toHaveText('100%');

  await page.getByRole('radio', { name: 'Fit', exact: true }).click();
  await expect(page.getByText('Focal point applies when the image is cropped (Cover).')).toBeVisible();
  await expect(page.getByRole('spinbutton', { name: 'Focal X (%)' })).toHaveCount(0);
  await page.getByRole('radio', { name: 'Fill', exact: true }).click();
  await expect(page.getByText('Focal point applies when the image is cropped (Cover).')).toBeVisible();
  await page.getByRole('radio', { name: 'Cover', exact: true }).click();
  await expect(page.getByRole('spinbutton', { name: 'Focal X (%)' })).toHaveValue('80');

  await page.getByRole('button', { name: 'Reset focal point (this format)', exact: true }).click();
  await expect(page.getByRole('spinbutton', { name: 'Focal X (%)' })).toHaveValue('50');
  await page.getByRole('button', { name: 'Set focal point: 100%, 50%' }).click();
  outputs = await persist();
  expect(outputs[0].children[0].focalPoint).toEqual({ x: 1, y: 0.5 });
  expect(outputs[1].children[0].focalPoint).toEqual({ x: 0.25, y: 0.5 });

  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Design name' })).toHaveValue('Editing UX');
  await fitContextMenuCanvas(page);
  await selectImage();
  await expect(page.getByRole('spinbutton', { name: 'Focal X (%)' })).toHaveValue('100');
  await expect.poll(() => canvasCenterPixel(page)).toEqual([0, 0, 255, 255]);
});

test('focal editor repositions explicit crops and preserves per-format settings', async ({ page }) => {
  const focalImage = {
    id: 'focal-image', originId: 'focal-image-origin', name: 'Focal image', type: 'image',
    src: FOCAL_IMAGE_DATA_URL, x: 150, y: 100, width: 100, height: 200,
    naturalWidth: 400, naturalHeight: 200, fitMode: 'cover', focalPoint: { x: 0, y: 0.5 },
    crop: { x: 0, y: 0, width: 100, height: 200 },
    rotation: 0, opacity: 1, locked: false, hidden: false, filters: ['brightness:1.1'],
    styles: [{ type: 'drop-shadow', color: '#000000', opacity: 0.4, distance: 4, angle: 45, size: 4, spread: 0 }],
  };
  const doc = {
    version: 13,
    mode: 'image',
    outputs: [{
      id: 'focal-square', formatId: 'custom-square', name: 'Square', width: 400, height: 400,
      background: '#ffffff', contentLinkGroup: 'focal-linked', children: [focalImage],
    }, {
      id: 'focal-second', formatId: 'custom-second', name: 'Second', width: 400, height: 400,
      background: '#ffffff', contentLinkGroup: 'focal-linked',
      children: [{
        ...focalImage, id: 'focal-second-image', focalPoint: { x: 0.25, y: 0.5 },
        crop: { x: 75, y: 0, width: 100, height: 200 },
      }],
    }],
  };
  const state = await installMocks(page, doc);
  const persist = async () => {
    const before = state.saveDocs.length;
    await page.getByRole('textbox', { name: 'Design name' }).click();
    await page.keyboard.press('Control+s');
    await expect.poll(() => state.saveDocs.length).toBeGreaterThan(before);
    return (state.saveDocs.at(-1) as any).outputs;
  };
  const selectImage = async () => {
    await page.getByRole('tab', { name: 'Layers', exact: true }).click();
    await page.locator('[data-element-id="focal-image"]').click();
    await page.getByRole('tab', { name: 'Inspector', exact: true }).click();
    await expect(page.getByRole('group', { name: 'Focal point preview' })).toBeVisible();
  };

  await openDesigner(page);
  await fitContextMenuCanvas(page);
  await selectImage();
  await expect.poll(() => canvasCenterPixel(page)).toEqual([255, 0, 0, 255]);

  await page.getByRole('button', { name: 'Set focal point: 100%, 50%' }).click();
  await expect.poll(() => canvasCenterPixel(page)).toEqual([0, 0, 255, 255]);
  let outputs = await persist();
  expect(outputs[0].children[0].focalPoint).toEqual({ x: 1, y: 0.5 });
  expect(outputs[0].children[0].crop).toEqual({ x: 300, y: 0, width: 100, height: 200 });
  expect(outputs[1].children[0].focalPoint).toEqual({ x: 0.25, y: 0.5 });
  expect(outputs[1].children[0].crop).toEqual({ x: 75, y: 0, width: 100, height: 200 });
  await expect(page.getByRole('img', { name: 'Second crop preview' }).locator('img')).toHaveAttribute('style', /left:\s*-75%/);

  await page.getByRole('button', { name: 'Undo (Ctrl+Z)', exact: true }).click();
  await selectImage();
  await expect.poll(() => canvasCenterPixel(page)).toEqual([255, 0, 0, 255]);
  await expect(page.getByRole('spinbutton', { name: 'Focal X (%)' })).toHaveValue('0');

  const preview = page.getByRole('group', { name: 'Focal point preview' });
  const previewBox = await preview.boundingBox();
  if (!previewBox) throw new Error('Focal preview has no bounding box');
  const finalPointerX = previewBox.x + previewBox.width * 0.8;
  await page.mouse.move(previewBox.x + previewBox.width * 0.2, previewBox.y + previewBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(finalPointerX, previewBox.y + previewBox.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect.poll(() => canvasCenterPixel(page)).toEqual([0, 0, 255, 255]);
  const markerBox = await preview.locator('[data-focal-marker]').boundingBox();
  if (!markerBox) throw new Error('Focal marker has no bounding box');
  expect(Math.abs(markerBox.x + markerBox.width / 2 - finalPointerX)).toBeLessThanOrEqual(2);
  await page.getByRole('button', { name: 'Undo (Ctrl+Z)', exact: true }).click();
  await selectImage();
  await expect.poll(() => canvasCenterPixel(page)).toEqual([255, 0, 0, 255]);
  await expect(page.getByRole('spinbutton', { name: 'Focal X (%)' })).toHaveValue('0');

  const focalX = page.getByRole('spinbutton', { name: 'Focal X (%)' });
  await focalX.fill('80');
  await page.getByText('Focal point', { exact: true }).click();
  await expect.poll(() => canvasCenterPixel(page)).toEqual([0, 0, 255, 255]);

  await preview.dispatchEvent('wheel', {
    deltaY: -100,
    ctrlKey: true,
    clientX: previewBox.x + previewBox.width / 2,
    clientY: previewBox.y + previewBox.height / 2,
  });
  const resetZoom = page.getByRole('button', { name: 'Reset preview zoom' });
  await expect(resetZoom).toHaveText('272%');
  await expect(focalX).toHaveValue('80');
  await resetZoom.click();
  await expect(resetZoom).toHaveText('100%');
  await preview.getByRole('button', { name: 'Zoom in', exact: true }).click();
  await expect(resetZoom).toHaveText('125%');
  await preview.getByRole('button', { name: 'Zoom out', exact: true }).click();
  await expect(resetZoom).toHaveText('100%');

  await page.getByRole('radio', { name: 'Fit', exact: true }).click();
  await expect(page.getByText('Focal point applies when the image is cropped (Cover).')).toHaveCount(0);
  await expect(page.getByRole('spinbutton', { name: 'Focal X (%)' })).toHaveValue('80');
  await page.getByRole('radio', { name: 'Fill', exact: true }).click();
  await expect(page.getByText('Focal point applies when the image is cropped (Cover).')).toHaveCount(0);
  await expect(page.getByRole('spinbutton', { name: 'Focal X (%)' })).toHaveValue('80');
  await page.getByRole('radio', { name: 'Cover', exact: true }).click();
  await expect(page.getByRole('spinbutton', { name: 'Focal X (%)' })).toHaveValue('80');

  await page.getByRole('button', { name: 'Reset focal point (this format)', exact: true }).click();
  await expect(page.getByRole('spinbutton', { name: 'Focal X (%)' })).toHaveValue('50');
  await page.getByRole('button', { name: 'Set focal point: 100%, 50%' }).click();
  outputs = await persist();
  expect(outputs[0].children[0].focalPoint).toEqual({ x: 1, y: 0.5 });
  expect(outputs[0].children[0].crop).toEqual({ x: 300, y: 0, width: 100, height: 200 });
  expect(outputs[1].children[0].focalPoint).toEqual({ x: 0.25, y: 0.5 });
  expect(outputs[1].children[0].crop).toEqual({ x: 75, y: 0, width: 100, height: 200 });

  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Design name' })).toHaveValue('Editing UX');
  await fitContextMenuCanvas(page);
  await selectImage();
  await expect(page.getByRole('spinbutton', { name: 'Focal X (%)' })).toHaveValue('100');
  await expect.poll(() => canvasCenterPixel(page)).toEqual([0, 0, 255, 255]);
});

test('focal editor adjusts an existing image without fit metadata', async ({ page }) => {
  const focalImage = {
    id: 'legacy-focal-image', name: 'Legacy focal image', type: 'image',
    src: FOCAL_IMAGE_DATA_URL, x: 150, y: 100, width: 100, height: 200,
    naturalWidth: 400, naturalHeight: 200,
    rotation: 0, opacity: 1, locked: false, hidden: false,
  };
  const state = await installMocks(page, {
    version: 13,
    mode: 'image',
    outputs: [{
      id: 'legacy-focal', formatId: 'custom-square', name: 'Square', width: 400, height: 400,
      background: '#ffffff', children: [focalImage],
    }],
  });

  await openDesigner(page);
  await fitContextMenuCanvas(page);
  await page.getByRole('tab', { name: 'Layers', exact: true }).click();
  await page.locator('[data-element-id="legacy-focal-image"]').click();
  await page.getByRole('tab', { name: 'Inspector', exact: true }).click();
  await expect(page.getByRole('group', { name: 'Focal point preview' })).toBeVisible();
  await page.getByRole('button', { name: 'Set focal point: 100%, 50%' }).click();
  await expect.poll(() => canvasCenterPixel(page)).toEqual([0, 0, 255, 255]);

  const before = state.saveDocs.length;
  await page.getByRole('textbox', { name: 'Design name' }).click();
  await page.keyboard.press('Control+s');
  await expect.poll(() => state.saveDocs.length).toBeGreaterThan(before);
  const saved = (state.saveDocs.at(-1) as any).outputs[0].children[0];
  expect(saved.fitMode).toBe('cover');
  expect(saved.focalPoint).toEqual({ x: 1, y: 0.5 });
});

test('focal editor repositions a legacy crop without fit metadata', async ({ page }) => {
  const focalImage = {
    id: 'legacy-crop-image', name: 'Legacy cropped image', type: 'image',
    src: FOCAL_IMAGE_DATA_URL, x: 150, y: 100, width: 100, height: 200,
    naturalWidth: 400, naturalHeight: 200,
    crop: { x: 0, y: 0, width: 100, height: 200 },
    rotation: 0, opacity: 1, locked: false, hidden: false,
  };
  const state = await installMocks(page, {
    version: 13,
    mode: 'image',
    outputs: [{
      id: 'legacy-crop', formatId: 'custom-square', name: 'Square', width: 400, height: 400,
      background: '#ffffff', children: [focalImage],
    }],
  });

  await openDesigner(page);
  await fitContextMenuCanvas(page);
  await page.getByRole('tab', { name: 'Layers', exact: true }).click();
  await page.locator('[data-element-id="legacy-crop-image"]').click();
  await page.getByRole('tab', { name: 'Inspector', exact: true }).click();
  await expect(page.getByRole('group', { name: 'Focal point preview' })).toBeVisible();
  await expect(page.getByText('Focal point applies when the image is cropped (Cover).')).toHaveCount(0);
  await expect(page.getByRole('spinbutton', { name: 'Focal X (%)' })).toHaveValue('0');
  await expect.poll(() => canvasCenterPixel(page)).toEqual([255, 0, 0, 255]);

  await page.getByRole('button', { name: 'Set focal point: 100%, 50%' }).click();
  await expect.poll(() => canvasCenterPixel(page)).toEqual([0, 0, 255, 255]);

  const before = state.saveDocs.length;
  await page.getByRole('textbox', { name: 'Design name' }).click();
  await page.keyboard.press('Control+s');
  await expect.poll(() => state.saveDocs.length).toBeGreaterThan(before);
  const saved = (state.saveDocs.at(-1) as any).outputs[0].children[0];
  expect(saved.fitMode).toBeUndefined();
  expect(saved.crop).toEqual({ x: 300, y: 0, width: 100, height: 200 });
  expect(saved.focalPoint).toEqual({ x: 1, y: 0.5 });

  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Design name' })).toHaveValue('Editing UX');
  await fitContextMenuCanvas(page);
  await page.getByRole('tab', { name: 'Layers', exact: true }).click();
  await page.locator('[data-element-id="legacy-crop-image"]').click();
  await page.getByRole('tab', { name: 'Inspector', exact: true }).click();
  await expect(page.getByRole('spinbutton', { name: 'Focal X (%)' })).toHaveValue('100');
  await expect.poll(() => canvasCenterPixel(page)).toEqual([0, 0, 255, 255]);
});

test('selected words retain independent colors through autosave and reopen', async ({ page }) => {
  const state = await installMocks(page);
  await openDesigner(page);
  await selectBodyCopy(page);
  await editText(page);

  await page.locator('[data-text-editor-id="body-copy"]').evaluate((editor) => {
    const range = document.createRange();
    range.setStart(editor.firstChild!, 6);
    range.setEnd(editor.firstChild!, 11);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  const colorInput = page.getByLabel('Text color', { exact: true });
  await colorInput.dispatchEvent('mousedown');
  await colorInput.evaluate((input: HTMLInputElement) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '#ff0000');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '#00ff00');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.getByRole('textbox', { name: 'Design name' }).click();

  await expect.poll(() => {
    const children = state.doc.outputs[0].children as Array<Record<string, unknown>>;
    return JSON.stringify(children[0]?.richText);
  }).toContain('rgb(0, 255, 0)');
  const children = state.doc.outputs[0].children as Array<Record<string, unknown>>;
  expect(children[0]?.text).toBe('Hello world');
  expect(JSON.stringify(children[0]?.richText)).toContain('Hello ');
  expect(JSON.stringify(children[0]?.richText)).toContain('world');

  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Design name' })).toHaveValue('Editing UX');
  await editText(page);
  await expect(page.locator('[data-text-editor-id="body-copy"]')).toContainText('Hello world');
});

test('Inspector font weight styles only the highlighted text run', async ({ page }) => {
  const state = await installMocks(page);
  await openDesigner(page);
  await selectBodyCopy(page);
  await editText(page);

  await page.locator('[data-text-editor-id="body-copy"]').evaluate((editor) => {
    const range = document.createRange();
    range.setStart(editor.firstChild!, 6);
    range.setEnd(editor.firstChild!, 11);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await page.getByRole('combobox', { name: 'Weight', exact: true }).selectOption('700');
  await page.getByRole('textbox', { name: 'Design name' }).click();

  await expect.poll(() => state.doc.outputs[0].children[0].richText).toEqual([
    { text: 'Hello ' },
    { text: 'world', fontWeight: 700 },
  ]);
  expect(state.doc.outputs[0].children[0].fontWeight).toBeUndefined();
  expect(state.doc.outputs[0].children[0].text).toBe('Hello world');

  // The ticket's own flow: after the Inspector edit, keep typing in the
  // editor, then leave — the run must survive the commit with the new text.
  await editText(page);
  await page.locator('[data-text-editor-id="body-copy"]').evaluate((editor) => {
    // The committed runs render as multiple text nodes — walk them so the
    // range addresses the same serialized offsets in either layout.
    const range = document.createRange();
    let startSet = false;
    let pos = 0;
    const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      const len = (node.textContent || '').length;
      if (!startSet && 6 <= pos + len) {
        range.setStart(node, 6 - pos);
        startSet = true;
      }
      if (startSet && 11 <= pos + len) {
        range.setEnd(node, 11 - pos);
        break;
      }
      pos += len;
      node = walker.nextNode();
    }
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await page.getByRole('combobox', { name: 'Weight', exact: true }).selectOption('700');
  await page.locator('[data-text-editor-id="body-copy"]').click();
  await page.keyboard.press('End');
  await page.keyboard.type('!');
  await page.getByRole('textbox', { name: 'Design name' }).click();

  await expect.poll(() => state.doc.outputs[0].children[0].text).toBe('Hello world!');
  // The caret sat inside the bold run, so the typed character joins it — the
  // regression that matters is that the Inspector's run (and the typing)
  // both survive the commit.
  await expect.poll(() => state.doc.outputs[0].children[0].richText).toEqual([
    { text: 'Hello ' },
    { text: 'world!', fontWeight: 700 },
  ]);

  // Typing BEFORE the Inspector edit must never lose the typed character:
  // the overlay declines to rewrite the DOM from store runs while uncommitted
  // typing has diverged the text, and commits the DOM as the user left it.
  await editText(page);
  await page.locator('[data-text-editor-id="body-copy"]').click();
  await page.keyboard.press('End');
  await page.keyboard.type('?');
  await page.locator('[data-text-editor-id="body-copy"]').evaluate((editor) => {
    const range = document.createRange();
    let startSet = false;
    let pos = 0;
    const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      const len = (node.textContent || '').length;
      if (!startSet && 6 <= pos + len) {
        range.setStart(node, 6 - pos);
        startSet = true;
      }
      if (startSet && 11 <= pos + len) {
        range.setEnd(node, 11 - pos);
        break;
      }
      pos += len;
      node = walker.nextNode();
    }
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await page.getByRole('combobox', { name: 'Weight', exact: true }).selectOption('700');
  await page.getByRole('textbox', { name: 'Design name' }).click();

  await expect.poll(() => state.doc.outputs[0].children[0].text).toBe('Hello world!?');
  // As in the earlier phase, the caret sat at the end of the bold run, so
  // the typed character extends it — the guard's promise is that the typing
  // and the Inspector's run both survive the commit untouched.
  await expect.poll(() => state.doc.outputs[0].children[0].richText).toEqual([
    { text: 'Hello ' },
    { text: 'world!?', fontWeight: 700 },
  ]);
});

test('Inspector weight styles the whole layer after Escape discards a highlight', async ({ page }) => {
  const state = await installMocks(page);
  await openDesigner(page);
  await selectBodyCopy(page);
  await editText(page);

  await page.locator('[data-text-editor-id="body-copy"]').evaluate((editor) => {
    const range = document.createRange();
    range.setStart(editor.firstChild!, 6);
    range.setEnd(editor.firstChild!, 11);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });

  // Escape ends the edit without a pointer or focus path through the Panel,
  // so the remembered highlight must not survive into the Inspector.
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-text-editor-id="body-copy"]')).toHaveCount(0);

  await page.getByRole('combobox', { name: 'Weight', exact: true }).selectOption('700');
  await page.getByRole('textbox', { name: 'Design name' }).click();

  await expect.poll(() => state.doc.outputs[0].children[0].fontWeight).toBe(700);
  expect(state.doc.outputs[0].children[0].text).toBe('Hello world');
  expect(state.doc.outputs[0].children[0].richText).toBeUndefined();
});

test('Enter mid-line commits the new line after the break, not at the end', async ({ page }) => {
  const state = await installMocks(page);
  await openDesigner(page);
  await editText(page);

  const editor = page.locator('[data-text-editor-id="body-copy"]');
  await editor.click();
  // Put the caret after 'Hel'; Chrome wraps the rest of the line in a div.
  await editor.evaluate((node) => {
    const range = document.createRange();
    range.setStart(node.firstChild!, 3);
    range.collapse(true);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await page.keyboard.press('Enter');
  await expect(editor.locator('div')).toHaveCount(1);

  await page.getByRole('textbox', { name: 'Design name' }).click();
  // The break separates the two lines, so it is committed before 'lo world'
  // instead of being appended after the whole edit.
  await expect.poll(() => state.doc.outputs[0].children[0].text).toBe('Hel\nlo world');
});

test('Enter at the end of a line commits the empty line it shows', async ({ page }) => {
  const state = await installMocks(page);
  await openDesigner(page);
  await editText(page);

  const editor = page.locator('[data-text-editor-id="body-copy"]');
  await editor.click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');

  await page.getByRole('textbox', { name: 'Design name' }).click();
  // Chrome keeps the empty line open with a placeholder <br> inside a block;
  // that placeholder is the one line the user sees, not an extra blank line.
  await expect.poll(() => state.doc.outputs[0].children[0].text).toBe('Hello world\n');
});

test('Edit as Video preserves the source and opens a timed editable design through resize and reload', async ({ page }) => {
  const originalSource = structuredClone(editAsVideoSourceDoc);
  const state = await installMocks(page, editAsVideoSourceDoc);
  await openDesigner(page);

  await page.getByRole('menuitem', { name: 'File', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Edit as Video', exact: true }).click();
  await page.getByRole('spinbutton', { name: 'Page duration (seconds)' }).fill('2');
  await page.getByRole('button', { name: 'Create video design' }).click();

  await expect(page.getByText('Your video design is ready')).toBeVisible();
  await expect(page.getByText('3 scenes across 2 variants. The original static design remains separate.')).toBeVisible();
  await expect(page.getByText(/Scene 1: icon rasterized/)).toBeVisible();
  expect(state.conversionCalls).toEqual([{ pageDurationMs: 2000, idempotencyKey: expect.any(String) }]);
  expect(state.doc).toEqual(originalSource);
  expect(state.saveDocs).toHaveLength(0);

  await page.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByRole('textbox', { name: 'Design name' })).toHaveValue('Editing UX — Video');
  await expect(page).toHaveURL(new RegExp(`designId=${VIDEO_DESIGN_ID}`));
  await expect(page.locator('.konva-stage').first()).toBeVisible();

  await page.getByRole('button', { name: 'Add format', exact: true }).click();
  await page.getByRole('checkbox', { name: /Instagram Reel \(Video\)/ }).check();
  await page.getByRole('button', { name: 'Add 1 format', exact: true }).click();
  await expect.poll(() => state.videoSaveDocs.length).toBeGreaterThan(0);
  const savedVideo = state.videoSaveDocs.at(-1) as any;
  expect(savedVideo.outputs).toHaveLength(3);
  const resized = savedVideo.outputs[2];
  expect(resized.width).toBe(1080);
  expect(resized.height).toBe(1920);
  expect(resized.durationMs).toBe(4000);
  expect(resized.tracks.flatMap((track: any) => track.clips).map((clip: any) => [clip.startMs, clip.endMs])).toEqual([
    [0, 2000], [0, 2000], [0, 2000], [2000, 4000], [0, 2000],
  ]);

  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Design name' })).toHaveValue('Editing UX — Video', { timeout: 60_000 });
  await expect(page.locator('.konva-stage').first()).toBeVisible({ timeout: 60_000 });
  expect(state.videoDoc.outputs).toHaveLength(3);
  expect(state.doc).toEqual(originalSource);
  expect(state.saveDocs).toHaveLength(0);
});

test('canvas-aware text defaults and auto-fit survive variants, reload, and export', async ({ page }) => {
  const doc = structuredClone(initialDoc) as any;
  doc.outputs[0].name = 'Small';
  doc.outputs[0].children[0].originId = 'body-origin';
  const story = structuredClone(doc.outputs[0]);
  story.id = 'story-output';
  story.name = 'Story';
  story.width = 1080;
  story.height = 1920;
  story.children = story.children.map((child: any) => ({ ...child, id: `story-${child.id}` }));
  doc.outputs.push(story);
  const state = await installMocks(page, doc);
  const persist = async () => {
    const before = state.saveDocs.length;
    await page.keyboard.press('Control+s');
    await expect.poll(() => state.saveDocs.length).toBeGreaterThan(before);
  };
  const addDefaultText = async () => {
    const stage = page.locator('.konva-stage').first();
    await stage.click({ button: 'right', position: { x: 60, y: 150 } });
    await page.getByRole('button', { name: 'Add Text', exact: true }).click();
    await persist();
  };

  await openDesigner(page);
  await addDefaultText();
  expect((state.saveDocs.at(-1) as any).outputs[0].children.find((child: any) => child.text === 'Text')).toMatchObject({
    fontSize: 16,
    autoFit: false,
  });

  await page.locator('[data-format-select="story-output"]').click();
  await addDefaultText();
  // Adding text on Small also placed a linked copy on Story, so the text added here is the last one.
  expect((state.saveDocs.at(-1) as any).outputs[1].children.filter((child: any) => child.text === 'Text').at(-1)).toMatchObject({
    fontSize: 43,
    autoFit: false,
  });

  // The selected text's Inspector also has a "Body Small" style button, so match the format tile.
  await page.getByRole('button', { name: /Small 400×400/ }).click();
  await selectBodyCopy(page);
  const autoFit = page.getByRole('switch', { name: 'Auto-fit text', exact: true });
  await expect(autoFit).toHaveAttribute('aria-checked', 'false');
  await autoFit.click();
  await page.getByRole('spinbutton', { name: 'Minimum font size', exact: true }).fill('6');
  await page.getByRole('spinbutton', { name: 'Size', exact: true }).fill('64');
  await editText(page);
  const longValue = 'social media managers unbrokenSupercalifragilisticExpialidocious';
  await page.locator('[data-text-editor-id="body-copy"]').fill(longValue);
  await page.getByRole('textbox', { name: 'Design name' }).click();
  await persist();

  const saved = state.saveDocs.at(-1) as any;
  expect(saved.outputs[0].children[0]).toMatchObject({
    text: longValue,
    width: 300,
    height: 40,
    fontSize: 64,
    autoFit: true,
    autoFitMinFontSize: 6,
  });
  expect(saved.outputs[1].children[0]).toMatchObject({
    text: longValue,
    fontSize: 230,
    autoFit: true,
    autoFitMinFontSize: 22,
  });

  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Design name' })).toHaveValue('Editing UX');
  await selectBodyCopy(page);
  await expect(page.getByRole('switch', { name: 'Auto-fit text', exact: true })).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByRole('spinbutton', { name: 'Minimum font size', exact: true })).toHaveValue('6');
  await expect(page.getByRole('spinbutton', { name: 'Size', exact: true })).toHaveValue('64');

  await page.getByRole('button', { name: 'Export', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Save to Files' }).click();
  await page.getByRole('button', { name: 'Next: Choose Folder' }).click();
  await page.getByRole('button', { name: 'Next: Export 2 files' }).click();
  await page.getByRole('button', { name: 'Export 2 files', exact: true }).click();
  await expect(page.getByRole('link', { name: /\.png$/ })).toHaveCount(2);
  const rendered = state.renderDocs.slice(-2);
  expect(rendered.flatMap((renderedDoc: any) => renderedDoc.outputs[0].children)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ text: longValue, autoFit: true, autoFitMinFontSize: 6 }),
      expect.objectContaining({ text: longValue, autoFit: true, autoFitMinFontSize: 22 }),
    ])
  );
});

test('format card controls stay separated and custom format actions survive removal Undo and reload', async ({ page }) => {
  const doc = {
    version: 13,
    mode: 'image',
    outputs: [{
      id: 'format-first', formatId: 'ig-post', name: 'First', width: 400, height: 400,
      background: '#ffffff', children: [{
        id: 'first-copy', originId: 'shared-copy', type: 'text', text: 'First',
        x: 20, y: 20, width: 200, height: 40, rotation: 0, opacity: 1, locked: false, hidden: false,
      }],
    }, {
      id: 'format-second', formatId: 'x-post', name: 'Second', width: 600, height: 400,
      background: '#ffffff', children: [{
        id: 'second-copy', originId: 'shared-copy', type: 'text', text: 'Second',
        x: 20, y: 20, width: 200, height: 40, rotation: 0, opacity: 1, locked: false, hidden: false,
      }],
    }],
  };
  const state = await installMocks(page, doc);
  await openDesigner(page);

  const firstCard = page.locator('[data-format-card="format-first"]');
  const secondCard = page.locator('[data-format-card="format-second"]');
  await expect(firstCard).toBeVisible();
  await expect(secondCard.getByRole('button', { name: 'Remove format' })).toBeHidden();
  await secondCard.hover();
  await expect(secondCard.getByRole('button', { name: 'Remove format' })).toBeVisible();

  const boxesInside = async (card: Locator) => {
    const cardBox = await card.boundingBox();
    if (!cardBox) throw new Error('Format card has no bounding box');
    const controls = card.locator('button[aria-label="Freeze format"], button[aria-label^="Format actions for"], button[aria-label="Remove format"]');
    for (const control of await controls.all()) {
      const box = await control.boundingBox();
      if (!box) throw new Error('Format control has no bounding box');
      expect(box.width).toBeGreaterThanOrEqual(28);
      expect(box.height).toBeGreaterThanOrEqual(28);
      expect(box.x).toBeGreaterThanOrEqual(cardBox.x);
      expect(box.y).toBeGreaterThanOrEqual(cardBox.y);
      expect(box.x + box.width).toBeLessThanOrEqual(cardBox.x + cardBox.width);
      expect(box.y + box.height).toBeLessThanOrEqual(cardBox.y + cardBox.height);
    }
  };
  await boxesInside(firstCard);
  await boxesInside(secondCard);
  const firstRemove = await firstCard.getByRole('button', { name: 'Remove format' }).boundingBox();
  const secondFreeze = await secondCard.getByRole('button', { name: 'Freeze format' }).boundingBox();
  if (!firstRemove || !secondFreeze) throw new Error('Adjacent format controls are missing');
  expect(firstRemove.x + firstRemove.width).toBeLessThan(secondFreeze.x);

  await secondCard.getByRole('button', { name: 'Format actions for Second' }).click();
  await page.getByRole('button', { name: /Unlink edits between formats/ }).click();
  await expect(page.getByRole('button', { name: 'Resume linked editing' })).toBeVisible();
  await secondCard.getByRole('button', { name: 'Format actions for Second' }).click();
  await expect(page.getByRole('button', { name: /Link edits across formats/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Unlink edits between formats' })).toHaveCount(0);

  await page.getByRole('button', { name: 'Add format', exact: true }).click();
  await page.getByPlaceholder('W', { exact: true }).fill('1920');
  await page.getByPlaceholder('H', { exact: true }).fill('1080');
  await page.getByRole('button', { name: 'Add custom size', exact: true }).click();
  let customCard = page.locator('[data-format-card]', { hasText: 'Custom size' });
  await expect(customCard).toBeVisible();
  await expect(customCard.getByText('1920×1080', { exact: true })).toHaveCount(1);

  await customCard.getByRole('button', { name: 'Format actions for Custom size' }).click();
  await page.getByRole('button', { name: 'Rename format', exact: true }).click();
  const renameDialog = page.getByRole('dialog', { name: 'Rename format' });
  await renameDialog.getByRole('textbox', { name: 'Format name' }).fill('Landscape campaign');
  await renameDialog.getByRole('button', { name: 'Save', exact: true }).click();
  customCard = page.locator('[data-format-card]', { hasText: 'Landscape campaign' });
  await expect(customCard).toBeVisible();

  await customCard.getByRole('button', { name: 'Remove format' }).click();
  await expect(page.locator('[role="status"]', { hasText: 'Format “Landscape campaign” removed' })).toBeVisible();
  await expect(page.locator('[data-format-card]')).toHaveCount(2);
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(page.locator('[data-format-card]')).toHaveCount(3);
  await expect(page.locator('[data-format-card]', { hasText: 'Landscape campaign' })).toBeVisible();

  const savesBefore = state.saveDocs.length;
  await page.keyboard.press('Control+s');
  await expect.poll(() => state.saveDocs.length).toBeGreaterThan(savesBefore);
  const saved = state.saveDocs.at(-1) as any;
  expect(saved.outputs.map((output: any) => output.name)).toEqual([
    'First', 'Second', 'Landscape campaign',
  ]);
  expect(saved.outputs[2]).toMatchObject({ formatId: 'custom', width: 1920, height: 1080 });
  expect(saved.outputs[0].children[0].originId).toBe('shared-copy');
  expect(saved.outputs[1].children[0].originId).toBe('shared-copy');

  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Design name' })).toHaveValue('Editing UX', { timeout: 60_000 });
  await expect(page.locator('[data-format-card]', { hasText: 'Landscape campaign' })).toBeVisible();
});

test('shape insertion stays on an independent format through save, reload, and export', async ({ page }) => {
  const independentDoc = structuredClone(initialDoc) as any;
  Object.assign(independentDoc.outputs[0], {
    id: 'linked-output', formatId: 'custom', name: 'Linked', contentLinkGroup: 'browser-linked-group',
  });
  const independentOutput = structuredClone(independentDoc.outputs[0]);
  Object.assign(independentOutput, {
    id: 'independent-output', name: 'Independent', contentLinkGroup: 'browser-independent-group',
  });
  independentOutput.children = independentOutput.children.map((child: any) => {
    const { originId, ...independentChild } = child;
    void originId;
    return { ...independentChild, id: `independent-${child.id}` };
  });
  independentDoc.outputs.push(independentOutput);
  const state = await installMocks(page, independentDoc);
  const expectLocalShape = (doc: any) => {
    expect(doc.outputs[0].children.filter((child: any) => child.type === 'shape')).toHaveLength(0);
    expect(doc.outputs[1].children.filter((child: any) => child.type === 'shape')).toHaveLength(1);
    expect(doc.outputs[1].contentLinkGroup).toBe('browser-independent-group');
    expect(doc.outputs[0].contentLinkGroup).not.toBe(doc.outputs[1].contentLinkGroup);
  };
  await openDesigner(page);
  await selectDesignFormat(page, 'independent-output');

  const stage = page.locator('.konva-stage').first();
  // The canvas menu opens only on the bare stage: right of the 20px ruler,
  // left of the artboard.
  await stage.click({ button: 'right', position: { x: 60, y: 150 } });
  await page.getByRole('button', { name: 'Add Shape', exact: true }).click();
  const savesBeforeInsert = state.saveDocs.length;
  await page.keyboard.press('Control+s');
  await expect.poll(() => state.saveDocs.length).toBeGreaterThan(savesBeforeInsert);
  expectLocalShape(state.saveDocs.at(-1));

  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Design name' })).toHaveValue('Editing UX');
  await expect(page.locator('.konva-stage').first()).toBeVisible();
  await selectDesignFormat(page, 'independent-output');
  await page.getByRole('button', { name: 'Export', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Save to Files' }).click();
  await page.getByRole('button', { name: 'Next: Choose Folder' }).click();
  await page.getByRole('button', { name: /Next: Export \d+ files?/ }).click();
  await page.getByRole('button', { name: /^Export \d+ files?$/ }).click();
  await expect(page.getByRole('link', { name: /\.png$/ }).first()).toBeVisible();
  expect(state.renderDocs.length).toBeGreaterThan(0);
  const renderedShapes = (state.renderDocs as any[]).flatMap((doc) =>
    doc.outputs.map((out: any) => [
      out.id,
      out.children.filter((child: any) => child.type === 'shape').length,
    ])
  );
  expect(renderedShapes).toContainEqual(['independent-output', 1]);
  expect(renderedShapes).toContainEqual(['linked-output', 0]);
  expect(renderedShapes).not.toContainEqual(['linked-output', 1]);
  expect(renderedShapes).not.toContainEqual(['independent-output', 0]);
});

test('cross-format Paste centers a complete group at the pointer through reload and export', async ({ page }) => {
  const doc = {
    version: 13,
    mode: 'image',
    outputs: [{
      id: 'paste-source', formatId: 'custom', name: 'Paste Source', contentLinkGroup: 'paste-source-link',
      width: 800, height: 600, background: '#ffffff',
      children: [{
        id: 'paste-group', type: 'group', name: 'Promo group', groupId: 'paste-move-source',
        x: 0, y: 0, width: 0, height: 0, rotation: 0, opacity: 1, locked: false, hidden: false,
      }, {
        id: 'paste-shape', originId: 'paste-shape-origin', parentId: 'paste-group', groupId: 'paste-move-source',
        type: 'shape', shape: 'rect', fill: '#eeeeff', x: 80, y: 100, width: 400, height: 220,
        rotation: 0, opacity: 1, locked: false, hidden: false,
      }, {
        id: 'paste-image', originId: 'paste-image-origin', parentId: 'paste-group', groupId: 'paste-move-source',
        type: 'image', src: PNG_DATA_URL, x: 120, y: 140, width: 160, height: 100,
        naturalWidth: 40, naturalHeight: 20, crop: { x: 0.1, y: 0.1, width: 0.8, height: 0.8 },
        fitMode: 'contain', focalPoint: { x: 0.25, y: 0.75 }, rotation: 8,
        opacity: 1, locked: false, hidden: false,
      }, {
        id: 'paste-text', originId: 'paste-text-origin', parentId: 'paste-group', groupId: 'paste-move-source',
        type: 'text', text: 'Pointer pasted headline', fontSize: 48, x: 100, y: 350, width: 500, height: 70,
        richText: [{ text: 'Pointer pasted headline', fontWeight: 700, fontSize: 48 }],
        rotation: 12, opacity: 1, locked: false, hidden: false,
      }],
    }, {
      id: 'paste-target', formatId: 'custom', name: 'Paste Target', contentLinkGroup: 'paste-target-link',
      width: 400, height: 400, background: '#ffffff',
      children: [{
        id: 'target-sentinel', type: 'text', text: 'Target', fontSize: 16,
        x: 160, y: 190, width: 80, height: 20, rotation: 0, opacity: 1, locked: false, hidden: false,
      }],
    }],
  };
  const state = await installMocks(page, doc);
  const persist = async () => {
    const before = state.saveDocs.length;
    await page.keyboard.press('Control+s');
    await expect.poll(() => state.saveDocs.length).toBeGreaterThan(before);
  };
  await openDesigner(page);
  await page.getByRole('tab', { name: 'Layers', exact: true }).click();
  await page.locator('[data-element-id="paste-group"]').click();
  // Shortcuts are canvas-focus-scoped, so the keys go to the canvas itself.
  const canvasRegion = page.getByRole('application', { name: 'Design canvas' });
  await canvasRegion.press('Control+c');
  await page.locator('[data-format-select="paste-target"]').click();

  // Keyboard paste retains its offset behavior and remains one atomic edit.
  await canvasRegion.press('Control+v');
  await persist();
  let savedTarget = (state.saveDocs.at(-1) as any).outputs[1];
  expect(savedTarget.children).toHaveLength(5);
  await canvasRegion.press('Control+z');
  await persist();
  expect((state.saveDocs.at(-1) as any).outputs[1].children).toHaveLength(1);

  const stage = page.locator('.konva-stage').first();
  // The canvas's own zoom buttons sit under the right-hand panel at this viewport.
  await page.getByRole('menuitem', { name: 'View', exact: true }).click();
  await page.getByRole('menuitem', { name: /Fit to Screen/ }).click();
  const box = await stage.boundingBox();
  if (!box) throw new Error('Canvas has no bounding box');
  const fitZoom = Math.min(box.width / 400, box.height / 400) * 0.85;
  const outputX = (box.width - 400 * fitZoom) / 2;
  const outputY = (box.height - 400 * fitZoom) / 2;
  await page.getByRole('menuitem', { name: 'View', exact: true }).click();
  await page.getByRole('menuitem', { name: /Zoom In/ }).click();
  const zoom = fitZoom * 1.2;
  // Pan by a known screen-space delta; Konva must still report document coordinates.
  await canvasRegion.focus();
  await page.keyboard.down('Space');
  await page.mouse.move(box.x + 30, box.y + 30);
  await page.mouse.down();
  await page.mouse.move(box.x + 45, box.y + 40, { steps: 4 });
  await page.mouse.up();
  await page.keyboard.up('Space');
  const clickPosition = {
    x: Math.round(outputX + 15 + 200 * zoom),
    y: Math.round(outputY + 10 + 200 * zoom),
  };
  await page.evaluate(() => {
    window.addEventListener('contextmenu', (event) => {
      (window as any).__designerContextPoint = { x: event.clientX, y: event.clientY };
    }, { once: true, capture: true });
  });
  await stage.click({ button: 'right', position: clickPosition });
  const contextPoint = await page.evaluate(() =>
    (window as any).__designerContextPoint as { x: number; y: number }
  );
  const expectedPointer = {
    x: (contextPoint.x - box.x - outputX - 15) / zoom,
    y: (contextPoint.y - box.y - outputY - 10) / zoom,
  };
  await page.getByRole('button', { name: 'Paste', exact: true }).click();
  await persist();

  savedTarget = (state.saveDocs.at(-1) as any).outputs[1];
  expect(savedTarget.children).toHaveLength(5);
  const pasted = savedTarget.children.filter((child: any) => child.id !== 'target-sentinel');
  const pastedGroup = pasted.find((child: any) => child.type === 'group');
  const sourceIds = new Set((doc.outputs[0].children as any[]).map((child) => child.id));
  const sourceOrigins = new Set((doc.outputs[0].children as any[]).map((child) => child.originId));
  expect(pasted.map((child: any) => child.type)).toEqual(['group', 'shape', 'image', 'text']);
  for (const child of pasted) {
    expect(sourceIds.has(child.id)).toBe(false);
    expect(sourceOrigins.has(child.originId)).toBe(false);
    if (child.parentId) expect(child.parentId).toBe(pastedGroup.id);
  }
  expect(new Set(pasted.filter((child: any) => child.groupId).map((child: any) => child.groupId)).size).toBe(1);
  expect(pastedGroup.groupId).not.toBe('paste-move-source');
  const leaves = pasted.filter((child: any) => child.type !== 'group');
  const left = Math.min(...leaves.map((child: any) => child.x));
  const right = Math.max(...leaves.map((child: any) => child.x + child.width));
  const top = Math.min(...leaves.map((child: any) => child.y));
  const bottom = Math.max(...leaves.map((child: any) => child.y + child.height));
  expect((left + right) / 2).toBeCloseTo(expectedPointer.x, 6);
  expect((top + bottom) / 2).toBeCloseTo(expectedPointer.y, 6);
  expect(pasted.find((child: any) => child.type === 'image')).toMatchObject({
    crop: { x: 0.1, y: 0.1, width: 0.8, height: 0.8 },
    focalPoint: { x: 0.25, y: 0.75 }, rotation: 8,
  });
  const pastedText = pasted.find((child: any) => child.type === 'text');
  expect(pastedText.fontSize).toBe(28);
  expect(pastedText.richText).toEqual([{
    text: 'Pointer pasted headline', fontWeight: 700, fontSize: 28,
  }]);
  expect((state.saveDocs.at(-1) as any).outputs[0].children).toEqual(doc.outputs[0].children);

  await canvasRegion.press('Control+z');
  await persist();
  expect((state.saveDocs.at(-1) as any).outputs[1].children).toHaveLength(1);
  await canvasRegion.press('Control+Shift+z');
  await persist();

  // The bare pasteboard opens the canvas menu. Its off-artboard point must clamp
  // the whole batch onto the target rather than using the keyboard fallback.
  // x=25 clears the 20 px vertical ruler and stays left of the fitted artboard.
  await stage.click({ button: 'right', position: { x: 25, y: 150 } });
  await page.getByRole('button', { name: 'Paste', exact: true }).click();
  await persist();
  savedTarget = (state.saveDocs.at(-1) as any).outputs[1];
  expect(savedTarget.children).toHaveLength(9);
  const canvasLeaves = savedTarget.children.slice(5).filter((child: any) => child.type !== 'group');
  const canvasLeft = Math.min(...canvasLeaves.map((child: any) => child.x));
  const canvasRight = Math.max(...canvasLeaves.map((child: any) => child.x + child.width));
  const canvasTop = Math.min(...canvasLeaves.map((child: any) => child.y));
  const canvasBottom = Math.max(...canvasLeaves.map((child: any) => child.y + child.height));
  expect(canvasLeft).toBe(0);
  expect(canvasRight).toBeLessThanOrEqual(400);
  expect(canvasTop).toBeGreaterThanOrEqual(0);
  expect(canvasBottom).toBeLessThanOrEqual(400);
  await canvasRegion.press('Control+z');
  await persist();
  expect((state.saveDocs.at(-1) as any).outputs[1].children).toHaveLength(5);
  await canvasRegion.press('Control+Shift+z');
  await persist();

  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Design name' })).toHaveValue('Editing UX');
  await page.locator('[data-format-select="paste-target"]').click();
  expect((state.doc as any).outputs[1].children).toHaveLength(9);
  const reloadedRuns = (state.doc as any).outputs[1].children
    .filter((child: any) => child.text === 'Pointer pasted headline')
    .flatMap((child: any) => child.richText);
  expect(reloadedRuns.map((run: any) => run.fontSize)).toEqual([28, 28]);

  await page.getByRole('button', { name: 'Export', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Save to Files' }).click();
  await page.getByRole('button', { name: 'Next: Choose Folder' }).click();
  await page.getByRole('button', { name: /Next: Export \d+ files?/ }).click();
  await page.getByRole('button', { name: /^Export \d+ files?$/ }).click();
  await expect(page.getByRole('link', { name: /\.png$/ }).first()).toBeVisible();
  const targetRender = (state.renderDocs as any[]).find((rendered) =>
    rendered.outputs.some((output: any) => output.id === 'paste-target')
  );
  const renderedTarget = targetRender.outputs.find((output: any) => output.id === 'paste-target');
  expect(renderedTarget.children.map((child: any) => child.type)).toEqual([
    'text', 'group', 'shape', 'image', 'text', 'group', 'shape', 'image', 'text',
  ]);
  const renderedHeadlines = renderedTarget.children.filter((child: any) => child.text === 'Pointer pasted headline');
  expect(renderedHeadlines).toHaveLength(2);
  expect(renderedHeadlines.flatMap((child: any) => child.richText).map((run: any) => run.fontSize)).toEqual([28, 28]);
  // Export sends one single-output document per rendered file.
  const renderedSource = (state.renderDocs as any[])
    .map((rendered) => rendered.outputs.find((output: any) => output.id === 'paste-source'))
    .find(Boolean);
  expect(renderedSource.children).toEqual(doc.outputs[0].children);
});

test('grouped mixed media survives Undo, independent clone, reload, and export', async ({ page }) => {
  const doc = {
    version: 13,
    mode: 'image',
    outputs: [{
      id: 'first-output', formatId: 'custom', name: 'First', contentLinkGroup: 'first-link',
      width: 400, height: 400, background: '#ffffff',
      children: [{
        id: 'first-sentinel', originId: 'first-origin', type: 'text', text: 'First output sentinel',
        x: 20, y: 20, width: 200, height: 40, rotation: 0, opacity: 1, locked: false, hidden: false,
      }],
    }, {
      id: 'source-output', formatId: 'custom', name: 'Source', contentLinkGroup: 'source-link',
      width: 400, height: 400, background: '#ffffff',
      children: [{
        id: 'mixed-background', originId: 'background-origin', type: 'shape', shape: 'rect', fill: '#eeeeff',
        x: 0, y: 0, width: 400, height: 400, rotation: 0, opacity: 1, locked: false, hidden: false,
      }, {
        id: 'mixed-logo', originId: 'logo-origin', type: 'image', src: PNG_DATA_URL,
        x: 20, y: 30, width: 80, height: 40, naturalWidth: 40, naturalHeight: 20,
        crop: { x: 0.1, y: 0.1, width: 0.8, height: 0.8 }, fitMode: 'contain',
        rotation: 0, opacity: 1, locked: false, hidden: false,
      }, {
        id: 'mixed-phone', originId: 'phone-origin', type: 'image', src: PNG_DATA_URL,
        x: 160, y: 80, width: 120, height: 220, naturalWidth: 100, naturalHeight: 200,
        rotation: 0, opacity: 1, locked: false, hidden: false,
      }, {
        id: 'mixed-copy', originId: 'copy-origin', type: 'text', text: 'Grouped mixed copy', fontSize: 28,
        x: 40, y: 330, width: 300, height: 50, rotation: 0, opacity: 1, locked: false, hidden: false,
      }],
      pages: [{ id: 'source-page-two', name: 'Second slide', children: [{
        id: 'page-two-copy', originId: 'page-two-origin', type: 'text', text: 'Second slide copy',
        x: 30, y: 40, width: 240, height: 60, rotation: 0, opacity: 1, locked: false, hidden: false,
      }] }],
    }],
  };
  const state = await installMocks(page, doc);
  await openDesigner(page);
  const persist = async () => {
    const before = state.saveDocs.length;
    await page.keyboard.press('Control+s');
    await expect.poll(() => state.saveDocs.length).toBeGreaterThan(before);
  };
  const assertClone = (saved: any) => {
    expect(saved.outputs).toHaveLength(3);
    const source = saved.outputs[1];
    const cloned = saved.outputs[2];
    expect(cloned.contentLinkGroup).not.toBe(source.contentLinkGroup);
    expect(cloned.children.map((el: any) => el.type)).toEqual(source.children.map((el: any) => el.type));
    expect(cloned.pages).toHaveLength(source.pages.length);
    expect(JSON.stringify(cloned)).not.toContain('First output sentinel');
    for (const children of [cloned.children, ...cloned.pages.map((item: any) => item.children)]) {
      const ids = new Set(children.map((el: any) => el.id));
      for (const el of children) {
        expect(el.originId).toBeUndefined();
        if (el.parentId) expect(ids.has(el.parentId)).toBe(true);
      }
    }
    expect(cloned.children.find((el: any) => el.naturalWidth === 40)?.crop).toEqual({
      x: 0.1, y: 0.1, width: 0.8, height: 0.8,
    });
    return cloned;
  };

  await selectDesignFormat(page, 'source-output');
  await page.getByRole('menuitem', { name: 'View', exact: true }).click();
  await page.getByRole('menuitem', { name: /Fit to Screen/ }).click();
  const canvas = await fittedCanvas(page);
  const marqueeFrom = canvas.point(-10, 5);
  const marqueeTo = canvas.point(300, 390);
  await page.mouse.move(marqueeFrom.x, marqueeFrom.y);
  await page.mouse.down();
  await page.mouse.move(marqueeTo.x, marqueeTo.y, { steps: 12 });
  await page.mouse.up();
  await page.keyboard.press('Control+g');
  await persist();

  // The first save that lands after Ctrl+S still has to be the grouped doc. Poll
  // the mock's saved copy instead of reading whichever save happened to arrive
  // first (a pending autosave can win the race).
  await expect.poll(() => (state.saveDocs.at(-1) as any)?.outputs?.[1]?.children
    ?.some((el: any) => el.type === 'group')).toBe(true);
  const grouped = (state.saveDocs.at(-1) as any).outputs[1];
  const group = grouped.children.find((el: any) => el.type === 'group');
  expect(group).toBeTruthy();
  expect(grouped.children.filter((el: any) => el.parentId === group.id)).toHaveLength(4);
  expect((state.saveDocs.at(-1) as any).outputs[0].children.some((el: any) => el.parentId)).toBe(false);
  await page.getByRole('tab', { name: 'Inspector', exact: true }).click();
  await expect(page.getByRole('spinbutton', { name: 'W', exact: true })).toHaveValue('400');
  await expect(page.getByRole('spinbutton', { name: 'H', exact: true })).toHaveValue('400');

  await page.getByRole('button', { name: 'Undo (Ctrl+Z)', exact: true }).click();
  await persist();
  expect((state.saveDocs.at(-1) as any).outputs[1].children.some((el: any) => el.type === 'group')).toBe(false);
  expect((state.saveDocs.at(-1) as any).outputs[1].children).toHaveLength(4);
  await page.getByRole('button', { name: 'Redo (Ctrl+Shift+Z)', exact: true }).click();
  await persist();

  await page.getByRole('button', { name: 'Add format', exact: true }).click();
  await page.getByRole('radio', { name: 'Independent copies (carousel / pages)' }).check();
  await page.getByRole('checkbox', { name: /Instagram Story/ }).check();
  await page.getByRole('button', { name: 'Add 1 format', exact: true }).click();
  await persist();
  const cloned = assertClone(state.saveDocs.at(-1));
  await page.getByRole('tab', { name: 'Layers', exact: true }).click();
  for (const el of cloned.children) {
    await expect(page.locator(`[data-element-id="${el.id}"]`)).toBeVisible();
  }
  await page.getByRole('button', { name: 'Second slide', exact: true }).click();
  for (const el of cloned.pages[0].children) {
    await expect(page.locator(`[data-element-id="${el.id}"]`)).toBeVisible();
  }

  await page.getByRole('button', { name: 'Undo (Ctrl+Z)', exact: true }).click();
  await persist();
  expect((state.saveDocs.at(-1) as any).outputs).toHaveLength(2);
  await page.getByRole('button', { name: 'Redo (Ctrl+Shift+Z)', exact: true }).click();
  await persist();
  assertClone(state.saveDocs.at(-1));

  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Design name' })).toHaveValue('Editing UX', { timeout: 60_000 });
  await page.locator(`[data-format-select="${cloned.id}"]`).click();
  assertClone(state.doc);
  const rendersBeforeExport = state.renderDocs.length;
  await page.getByRole('button', { name: 'Export', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Save to Files' }).click();
  await page.getByRole('button', { name: 'Next: Choose Folder' }).click();
  await page.getByRole('button', { name: /Next: Export \d+ files?/ }).click();
  await page.getByRole('button', { name: /^Export \d+ files?$/ }).click();
  await expect(page.getByRole('link', { name: /\.png$/ }).first()).toBeVisible();
  expect(state.renderDocs.length).toBeGreaterThan(rendersBeforeExport);
  const exported = state.renderDocs
    .slice(rendersBeforeExport)
    .map((rendered: any) => rendered.outputs[0])
    .find((output: any) =>
      output.formatId === 'ig-story' && output.children.some((el: any) => el.type === 'group'));
  expect(exported).toBeTruthy();
  const exportedIds = new Set(exported.children.map((el: any) => el.id));
  expect(exported.children.filter((el: any) => el.parentId)).toHaveLength(4);
  for (const el of exported.children) {
    expect(el.originId).toBeUndefined();
    if (el.parentId) expect(exportedIds.has(el.parentId)).toBe(true);
  }
});

test('text effects remain editable through Paint layers, preview, undo, reopen, and export', async ({ page }) => {
  const state = await installMocks(page);
  const children = state.doc.outputs[0].children as Array<Record<string, unknown>>;
  children.push({
    id: 'empty-paint', type: 'raster', name: 'Paint layer', x: 0, y: 0,
    width: 400, height: 400, rotation: 0, opacity: 1, locked: false, hidden: false,
  });
  await openDesigner(page);
  await editText(page);
  await page.getByRole('textbox', { name: 'Design name' }).click();
  await page.getByRole('tab', { name: 'Effects', exact: true }).click();

  const textEffects = page.getByRole('region', { name: 'Text Effects', exact: true });
  for (const name of ['Arc', 'Wave', 'Circle', 'Drop shadow']) {
    await textEffects.getByRole('button', { name, exact: true }).click();
  }
  await expect.poll(() => JSON.stringify(state.doc.outputs[0].children[0])).toContain('textShadow');
  expect(state.doc.outputs[0].children).toHaveLength(3);
  expect(state.doc.outputs[0].children[0].type).toBe('text');
  await editBodyCopyWithPointer(page);
  await page.getByRole('textbox', { name: 'Design name' }).click();

  await page.getByRole('button', { name: 'Undo (Ctrl+Z)' }).click();
  await expect.poll(() => state.doc.outputs[0].children[0].textShadow).toBeUndefined();
  await page.getByRole('button', { name: 'Redo (Ctrl+Shift+Z)' }).click();
  await expect.poll(() => state.doc.outputs[0].children[0].textShadow).toBeDefined();
  await selectBodyCopy(page);

  const heading = page.getByRole('button', { name: 'Heading 1', exact: true });
  await heading.hover();
  await expect(page.getByRole('spinbutton', { name: 'Size', exact: true })).toHaveValue('32');
  await page.waitForTimeout(2300);
  expect(state.doc.outputs[0].children[0].fontSize).toBe(32);
  const designName = page.getByRole('textbox', { name: 'Design name' });
  // A rename dirties the real design without cancelling the render-only preview.
  await designName.fill('Editing UX preview save');
  expect(await heading.evaluate((button) => button.matches(':hover'))).toBe(true);
  const savesBeforePreview = state.saveDocs.length;
  await page.keyboard.press('Control+s');
  await expect.poll(() => state.saveDocs.length).toBeGreaterThan(savesBeforePreview);
  expect(JSON.stringify(state.saveDocs.at(-1))).toContain('"fontSize":32');
  expect(JSON.stringify(state.saveDocs.at(-1))).not.toContain('"fontSize":24');
  await designName.fill('Editing UX');
  await page.getByRole('button', { name: 'Export', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Save to Files' }).click();
  await page.getByRole('button', { name: 'Next: Choose Folder' }).click();
  await page.getByRole('button', { name: 'Next: Export 1 file' }).click();
  await page.getByRole('button', { name: 'Export 1 file', exact: true }).click();
  await expect(page.getByRole('link', { name: /\.png$/ })).toBeVisible();
  expect(JSON.stringify(state.renderDocs.at(-1))).toContain('"fontSize":32');
  expect(JSON.stringify(state.renderDocs.at(-1))).not.toContain('"fontSize":24');
  await page.getByText('Close', { exact: true }).click();
  await page.getByRole('textbox', { name: 'Design name' }).hover();
  await expect(page.getByRole('spinbutton', { name: 'Size', exact: true })).toHaveValue('32');
  await heading.click();
  await expect.poll(() => state.doc.outputs[0].children[0].fontSize).toBe(24);
  await page.getByRole('button', { name: 'Undo (Ctrl+Z)' }).click();
  await expect.poll(() => state.doc.outputs[0].children[0].fontSize).toBe(32);
  await page.getByRole('button', { name: 'Redo (Ctrl+Shift+Z)' }).click();
  await expect.poll(() => state.doc.outputs[0].children[0].fontSize).toBe(24);

  await expect.poll(() => JSON.stringify(state.saveDocs.at(-1) ?? {})).toContain('"fontSize":24');
  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Design name' })).toHaveValue('Editing UX');
  await expect(page.locator('.konva-stage').first()).toBeVisible();
  await selectBodyCopy(page);
  await editBodyCopyWithPointer(page);
  await page.getByRole('textbox', { name: 'Design name' }).click();

  await page.getByRole('button', { name: 'Export', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Save to Files' }).click();
  await page.getByRole('button', { name: 'Next: Choose Folder' }).click();
  await page.getByRole('button', { name: 'Next: Export 1 file' }).click();
  await page.getByRole('button', { name: 'Export 1 file', exact: true }).click();
  await expect(page.getByRole('link', { name: /\.png$/ })).toBeVisible();
  expect(JSON.stringify(state.renderDocs.at(-1))).toContain('textShadow');
  expect(JSON.stringify(state.renderDocs.at(-1))).toContain('textPath');
  const downloadEvent = page.waitForEvent('download');
  await page.getByRole('link', { name: /\.png$/ }).click();
  const download = await downloadEvent;
  expect(download.suggestedFilename()).toMatch(/\.png$/);
  expect(await download.failure()).toBeNull();
});

test('text formatting tiles preserve highlighted runs and clear multiple effects with one Undo', async ({ page }) => {
  const state = await installMocks(page);
  await openDesigner(page);
  await selectBodyCopy(page);
  await editText(page);

  await page.locator('[data-text-editor-id="body-copy"]').evaluate((editor) => {
    const range = document.createRange();
    range.setStart(editor.firstChild!, 6);
    range.setEnd(editor.firstChild!, 11);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  const colorInput = page.getByLabel('Text color', { exact: true });
  await colorInput.dispatchEvent('mousedown');
  await colorInput.evaluate((input: HTMLInputElement) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '#00ff00');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.getByRole('textbox', { name: 'Design name' }).click();
  await expect.poll(() => {
    const text = state.doc.outputs[0].children[0];
    return JSON.stringify(text.richText);
  }).toContain('"text":"world","fill":"rgb(0, 255, 0)"');

  const heading2 = page.getByRole('button', { name: 'Heading 2', exact: true });
  await heading2.click();
  await expect(heading2).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => state.doc.outputs[0].children[0].fontSize).toBe(18);
  expect(state.doc.outputs[0].children[0].richText).toEqual([
    { text: 'Hello ' },
    { text: 'world', fill: 'rgb(0, 255, 0)' },
  ]);

  const pairingHeading = page.getByRole('button', { name: 'Apply Editorial heading', exact: true });
  await expect(pairingHeading.locator('span').nth(1)).toHaveCSS('font-family', '"Playfair Display"');
  await pairingHeading.click();
  await expect(pairingHeading).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => state.doc.outputs[0].children[0].fontFamily).toBe('Playfair Display');
  expect(state.doc.outputs[0].children[0].richText).toEqual([
    { text: 'Hello ' },
    { text: 'world', fill: 'rgb(0, 255, 0)' },
  ]);

  await page.getByRole('button', { name: 'More spacing', exact: true }).click();
  await page.getByRole('spinbutton', { name: 'Paragraph space', exact: true }).fill('12');
  await page.getByRole('spinbutton', { name: 'Paragraph space', exact: true }).blur();
  await expect.poll(() => state.doc.outputs[0].children[0].paragraphSpacing).toBe(12);

  await page.getByRole('tab', { name: 'Effects', exact: true }).click();
  const wave = page.getByRole('button', { name: 'Wave', exact: true });
  const circle = page.getByRole('button', { name: 'Circle', exact: true });
  const gradient = page.getByRole('button', { name: 'Gradient', exact: true });
  const outline = page.getByRole('button', { name: 'Outline', exact: true });
  const shadow = page.getByRole('button', { name: 'Drop shadow', exact: true });
  for (const effect of [wave, gradient, outline, shadow]) await effect.click();
  for (const effect of [wave, gradient, outline, shadow]) {
    await expect(effect).toHaveAttribute('aria-pressed', 'true');
  }
  await expect.poll(() => {
    const text = state.doc.outputs[0].children[0];
    return !!(text.textPath?.includes(' Q ') && text.fillGradient && text.textStroke && text.textShadow);
  }).toBe(true);

  await circle.click();
  await expect(wave).toHaveAttribute('aria-pressed', 'false');
  await expect(circle).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => state.doc.outputs[0].children[0].textPath).toContain(' A ');

  const beforeClear = structuredClone(state.doc.outputs[0].children[0]);
  await page.getByRole('button', { name: 'Clear effects', exact: true }).click();
  await expect.poll(() => {
    const text = state.doc.outputs[0].children[0];
    return text.curve === 0 && text.textPath === undefined && text.fillGradient === undefined &&
      text.textStroke === undefined && text.textShadow === undefined && text.styles === undefined;
  }).toBe(true);
  const cleared = state.doc.outputs[0].children[0];
  expect(cleared.textPath).toBeUndefined();
  expect(cleared.curve).toBe(0);
  expect(cleared.fillGradient).toBeUndefined();
  expect(cleared.textStroke).toBeUndefined();
  expect(cleared.textShadow).toBeUndefined();
  expect(cleared.styles).toBeUndefined();
  expect(cleared.text).toBe('Hello world');
  expect(cleared.fill).toBe('#111111');
  expect(cleared.richText).toEqual(beforeClear.richText);
  await expect(page.getByRole('button', { name: 'Clear effects', exact: true })).toBeDisabled();

  await page.getByRole('button', { name: 'Undo (Ctrl+Z)', exact: true }).click();
  await expect.poll(() => state.doc.outputs[0].children[0]).toEqual(beforeClear);
  await selectBodyCopy(page);
  await page.getByRole('tab', { name: 'Effects', exact: true }).click();
  await expect(circle).toHaveAttribute('aria-pressed', 'true');
  await editBodyCopyWithPointer(page);
  await expect(page.locator('[data-text-editor-id="body-copy"]')).toBeVisible();
});

test('text effect bounds stay aligned through drag, resize, undo, and reopen', async ({ page }) => {
  const state = await installMocks(page);
  await openDesigner(page);
  await selectBodyCopy(page);
  await page.getByRole('tab', { name: 'Effects', exact: true }).click();
  const textEffects = page.getByRole('tabpanel', { name: 'Effects', exact: true });
  for (const name of ['Arc', 'Drop shadow', 'Outline']) {
    await textEffects.getByRole('button', { name, exact: true }).click();
  }
  await page.getByRole('button', { name: 'Hide panel', exact: true }).click();
  await page.getByRole('menuitem', { name: 'View', exact: true }).click();
  await page.getByRole('menuitem', { name: /Fit to Screen/ }).click();

  const dragFrom = await editingCanvasPoint(page, 100, 60);
  const dragTo = await editingCanvasPoint(page, 130, 80);
  await page.mouse.move(dragFrom.x, dragFrom.y);
  await page.mouse.down();
  await page.mouse.move(dragTo.x, dragTo.y, { steps: 6 });
  await page.mouse.up();
  await expect.poll(() => Math.abs(state.doc.outputs[0].children[0].x - 70)).toBeLessThanOrEqual(1);
  await expect.poll(() => Math.abs(state.doc.outputs[0].children[0].y - 60)).toBeLessThanOrEqual(1);

  const resizeFrom = await editingCanvasPoint(page, 370, 80);
  const resizeTo = await editingCanvasPoint(page, 390, 80);
  await page.mouse.move(resizeFrom.x, resizeFrom.y);
  await page.mouse.down();
  await page.mouse.move(resizeTo.x, resizeTo.y, { steps: 6 });
  await page.mouse.up();
  await expect.poll(() => Math.abs(state.doc.outputs[0].children[0].width - 320)).toBeLessThanOrEqual(1);
  expect(Math.abs(state.doc.outputs[0].children[0].x - 70)).toBeLessThanOrEqual(1);
  expect(Math.abs(state.doc.outputs[0].children[0].y - 60)).toBeLessThanOrEqual(1);
  expect(state.doc.outputs[0].children[0].height).toBeCloseTo(40, 5);

  const canvasRegion = page.getByRole('application', { name: 'Design canvas' });
  await canvasRegion.press('Control+z');
  await expect.poll(() => state.doc.outputs[0].children[0].width).toBe(300);
  await canvasRegion.press('Control+Shift+z');
  await expect.poll(() => Math.abs(state.doc.outputs[0].children[0].width - 320)).toBeLessThanOrEqual(1);

  await expect.poll(() => {
    const saved = state.saveDocs.at(-1) as any;
    return saved ? Math.abs(saved.outputs[0].children[0].width - 320) : Infinity;
  }).toBeLessThanOrEqual(1);
  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Design name' })).toHaveValue('Editing UX');
  await expect(page.locator('.konva-stage').first()).toBeVisible();
  expect(Math.abs(state.doc.outputs[0].children[0].x - 70)).toBeLessThanOrEqual(1);
  expect(Math.abs(state.doc.outputs[0].children[0].y - 60)).toBeLessThanOrEqual(1);
  expect(Math.abs(state.doc.outputs[0].children[0].width - 320)).toBeLessThanOrEqual(1);
  expect(state.doc.outputs[0].children[0].height).toBeCloseTo(40, 5);
  expect(state.doc.outputs[0].children[0]).toMatchObject({
    curve: 45,
    textShadow: { blur: 8, offsetX: 4, offsetY: 4 },
    textStroke: { color: '#000000', width: 2 },
  });
});

test('touchpad mode pans without changing zoom and pinches to zoom', async ({ page }) => {
  await installMocks(page);
  await openDesigner(page);
  await page.getByRole('menuitem', { name: 'View', exact: true }).click();
  await page.getByRole('menuitemcheckbox', { name: 'Touchpad mode' }).click();

  const zoom = page.getByRole('button', { name: 'Zoom out' }).locator('xpath=following-sibling::span[1]');
  const before = await zoom.textContent();
  const stage = page.locator('.konva-stage').first();
  const box = await stage.boundingBox();
  if (!box) throw new Error('Canvas has no bounding box');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(80, 40);
  await expect(zoom).toHaveText(before || '');

  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -100);
  await page.keyboard.up('Control');
  await expect(zoom).not.toHaveText(before || '');
});

test('Smart suggestions restore for the same layer without another request', async ({ page }) => {
  const state = await installMocks(page);
  await openDesigner(page);
  await editText(page);
  await page.getByRole('tab', { name: 'Text', exact: true }).click();
  await page.getByRole('button', { name: 'Smart suggestions' }).click();
  await expect(page.getByText('Use the saved accent')).toBeVisible();
  expect(state.suggestionCalls).toBe(1);

  await page.getByRole('textbox', { name: 'Design name' }).click();
  await page.getByRole('button', { name: 'Clear selection' }).click();
  await editText(page);
  await expect(page.getByText('Use the saved accent')).toBeVisible();
  expect(state.suggestionCalls).toBe(1);
});

async function dragImageFile(
  page: Page,
  x: number,
  y: number,
  options: {
    altKey?: boolean;
    shiftKey?: boolean;
    eventName?: 'dragover' | 'drop';
    type?: string;
    contents?: string;
  } = {}
) {
  const stage = page.locator('.konva-stage').first();
  const box = await stage.boundingBox();
  if (!box) throw new Error('Canvas has no bounding box');
  const scale = Math.min(box.width / 400, box.height / 400) * 0.85;
  const outputX = (box.width - 400 * scale) / 2;
  const outputY = (box.height - 400 * scale) / 2;
  const clientX = box.x + outputX + x * scale;
  const clientY = box.y + outputY + y * scale;
  await page.getByRole('application', { name: 'Design canvas' }).evaluate((container, point) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([point.contents], 'replacement', { type: point.type }));
    container.dispatchEvent(new DragEvent(point.eventName, {
      bubbles: true,
      cancelable: true,
      dataTransfer: transfer,
      clientX: point.clientX,
      clientY: point.clientY,
      altKey: point.altKey,
      shiftKey: point.shiftKey,
    }));
  }, {
    clientX,
    clientY,
    altKey: !!options.altKey,
    shiftKey: !!options.shiftKey,
    eventName: options.eventName || 'drop',
    type: options.type || 'image/png',
    contents: options.contents || 'replacement',
  });
}

async function dropPng(page: Page, x: number, y: number, altKey = false, shiftKey = false) {
  await dragImageFile(page, x, y, { altKey, shiftKey });
}

test('desktop workspace tabs switch the visible panel and keep View display-only', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await installMocks(page);
  await openDesigner(page);
  await expect(page.locator('[data-workspace-panel="inspector"]')).toBeVisible();
  await expect(page.getByRole('button', { name: 'History', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Versions', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Browse templates', exact: true })).toBeVisible();

  await page.getByRole('tab', { name: 'Layers', exact: true }).click();
  await expect(page.locator('[data-workspace-panel="layers"]')).toBeVisible();
  await expect(page.locator('[data-workspace-panel="brand"]')).toHaveCount(0);
  await selectWorkspaceTab(page, 'Brand');
  await expect(page.locator('[data-workspace-panel="brand"]')).toBeVisible();
  await expect(page.locator('[data-workspace-panel="layers"]')).toHaveCount(0);
  await selectWorkspaceTab(page, 'AI');
  await expect(page.locator('[data-workspace-panel="ai"]')).toBeVisible();
  await expect(page.locator('[data-workspace-panel="brand"]')).toHaveCount(0);

  await page.getByRole('menuitem', { name: 'View', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'Layers', exact: true })).toHaveCount(0);
  await expect(page.getByRole('menuitem', { name: 'History', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');

  const panel = page.locator('[data-workspace-panel="ai"]');
  const zoomControls = page.getByRole('group', { name: 'Canvas zoom controls' });
  const dark = await panel.evaluate((element) => getComputedStyle(element).backgroundColor);
  const darkZoom = await zoomControls.evaluate((element) => getComputedStyle(element).backgroundColor);
  await page.evaluate(() => {
    document.querySelectorAll('.dark').forEach((element) => element.classList.remove('dark'));
    document.documentElement.classList.add('light');
  });
  const light = await panel.evaluate((element) => getComputedStyle(element).backgroundColor);
  const lightZoom = await zoomControls.evaluate((element) => getComputedStyle(element).backgroundColor);
  expect(light).not.toBe(dark);
  expect(lightZoom).not.toBe(darkZoom);

  await page.evaluate(() => { document.dir = 'rtl'; });
  const rtl = await panel.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { panelLeft: rect.left, parentLeft: element.parentElement!.getBoundingClientRect().left };
  });
  expect(Math.abs(rtl.panelLeft - rtl.parentLeft)).toBeLessThan(2);

  await page.getByRole('button', { name: 'Hide panel', exact: true }).click();
  const expand = page.getByRole('button', { name: 'Expand properties panel', exact: true });
  await expect(expand).toHaveClass(/rounded-s-md/);
  await expect(expand).toContainText('Properties');
  await expect(expand).toHaveAttribute('data-tooltip-content', 'Show properties');
  const arrowRotation = await expand.locator('svg').evaluate((element) =>
    getComputedStyle(element).rotate
  );
  expect(arrowRotation).toBe('180deg');
});

test('canvas controls stay usable through workspace, viewport, and fullscreen changes', async ({ page }) => {
  const state = await installMocks(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await openDesigner(page);

  const canvas = page.getByRole('application', { name: 'Design canvas' });
  const controls = page.getByRole('group', { name: 'Canvas zoom controls' });
  const percentage = controls.locator('[aria-live="polite"]');
  const output = state.doc.outputs[0];

  const expectControlsInCanvas = async () => {
    await expect(controls).toBeVisible();
    const geometry = await controls.evaluate((element) => {
      const toolbar = element.getBoundingClientRect();
      const viewport = element.closest('[role="application"]')!.getBoundingClientRect();
      const hit = document.elementFromPoint(toolbar.x + toolbar.width / 2, toolbar.y + toolbar.height / 2);
      const ancestors: { className: string; left: number; scrollLeft: number }[] = [];
      for (let parent = element.parentElement; parent; parent = parent.parentElement) {
        ancestors.push({
          className: parent.className,
          left: parent.getBoundingClientRect().left,
          scrollLeft: parent.scrollLeft,
        });
      }
      return {
        inside: toolbar.left >= viewport.left && toolbar.bottom <= viewport.bottom,
        startAnchored: Math.abs(toolbar.left - viewport.left - 12) < 2,
        bottomAnchored: Math.abs(viewport.bottom - toolbar.bottom - 12) < 2,
        hit: !!hit?.closest('[data-testid="canvas-zoom-controls"]'),
        noScrolledAncestor: ancestors.every((ancestor) => ancestor.scrollLeft === 0),
        diagnostics: {
          toolbar: { x: toolbar.x, y: toolbar.y, width: toolbar.width, height: toolbar.height },
          viewport: { x: viewport.left, width: viewport.width, scrollLeft: viewport.scrollLeft },
          window: { width: window.innerWidth, scrollX: window.scrollX, direction: document.dir },
          panel: document.querySelector('[data-workspace-panel]')?.getAttribute('data-workspace-panel'),
          ancestors,
          hit: hit?.outerHTML.slice(0, 300),
        },
      };
    });
    expect(geometry, JSON.stringify(geometry.diagnostics)).toMatchObject({
      inside: true, startAnchored: true, bottomAnchored: true, hit: true, noScrolledAncestor: true,
    });
    expect(await canvas.evaluate((element) => element.closest('.overflow-y-auto')?.scrollLeft || 0)).toBe(0);
  };

  const expectFit = async () => {
    await controls.getByRole('button', { name: 'Fit to screen', exact: true }).click();
    const size = await canvas.evaluate((element) => ({ width: element.clientWidth, height: element.clientHeight }));
    const zoom = Math.min(size.width / output.width, size.height / output.height) * 0.85;
    await expect(percentage).toHaveText(`${Math.round(zoom * 100)}%`);
  };

  await expectControlsInCanvas();
  await expectFit();
  const fittedPercentage = await percentage.textContent();
  await controls.getByRole('button', { name: 'Zoom in', exact: true }).click();
  await expect(percentage).not.toHaveText(fittedPercentage || '');
  await expectFit();

  await page.getByRole('button', { name: 'Enter full screen', exact: true }).hover();
  await expect(page.locator('#tooltip')).toContainText('Full screen');
  await page.getByRole('button', { name: 'Enter full screen', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Exit full screen', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expectControlsInCanvas();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Enter full screen', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Export', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: /Save to Files/ })).toContainText('Export images or videos to your Files library');
  await expect(page.getByRole('menuitem', { name: /Create Post/ })).toContainText('Export this design and start a new post');
  await page.keyboard.press('Escape');

  for (const width of [1440, 1280, 1100]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(page.getByRole('button', { name: 'Export', exact: true })).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('button', { name: 'Enter full screen', exact: true })).toBeInViewport({ ratio: 1 });
    for (const name of ['Inspector', 'Layers', 'Elements', 'Brand', 'AI'] as const) {
      await selectWorkspaceTab(page, name);
      await expect(page.locator(`[data-workspace-panel="${name.toLowerCase()}"]`)).toBeVisible();
      await expectControlsInCanvas();
    }
    await expectFit();
  }

  await page.getByRole('button', { name: 'Hide panel', exact: true }).click();
  const restore = page.getByRole('button', { name: 'Expand properties panel', exact: true });
  await expect(restore).toContainText('Properties');
  await expectControlsInCanvas();
  await expectFit();
  await restore.click();
  await expect(page.locator('[data-workspace-panel="ai"]')).toBeVisible();

  await page.getByRole('button', { name: 'Hide panel', exact: true }).click();
  await page.reload();
  await expect(page.locator('[data-workspace-panel="ai"]')).toBeHidden();
  await page.getByRole('button', { name: 'Expand properties panel', exact: true }).click();
  await expect(page.locator('[data-workspace-panel="ai"]')).toBeVisible();

  await canvas.focus();
  const beforeKeyboard = await percentage.textContent();
  await page.keyboard.press('Control+=');
  await expect(percentage).not.toHaveText(beforeKeyboard || '');
  await page.getByRole('menuitem', { name: 'View', exact: true }).click();
  await page.getByRole('menuitem', { name: /Zoom Out/ }).click();
  await expect(percentage).toHaveText(beforeKeyboard || '');

  await page.setViewportSize({ width: 390, height: 844 });
  // A mobile workspace sheet is an overlay, not a docked panel: close it before
  // checking that the canvas controls are still reachable. The resize remounts
  // the sheet asynchronously, so wait for it to appear rather than sampling
  // visibility once — and wait for React to detach it before hit-testing. A
  // single visibility sample plus an immediate `elementFromPoint` loses that
  // race on slower CI runners and reports the sheet's controls as the hit.
  const mobileSheet = page.getByRole('region', { name: /^(Canvas|Inspector)$/ });
  await expect(mobileSheet).toBeVisible();
  await mobileSheet.getByRole('button', { name: 'Collapse panel', exact: true }).click();
  await expect(mobileSheet).toBeHidden();
  await expectControlsInCanvas();
  await expect(page.getByRole('button', { name: 'Expand properties panel', exact: true })).toBeHidden();
});

test('command homes, palette search, and Ctrl shortcuts preserve layer and pixel behavior', async ({ page }) => {
  const state = await installMocks(page);
  state.mediaOperations['bg-remove'] = { available: true };
  await openDesigner(page);

  await page.getByRole('menuitem', { name: 'Tools', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: /Generate Image/ })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /Workspace/ })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /Convert Text to Outlines/ })).toBeVisible();
  for (const removed of ['Remove Background', 'Inpaint…', 'Expand Image (AI)…', 'Auto-detect Subject', 'Replace Image…']) {
    await expect(page.getByRole('menuitem', { name: removed, exact: true })).toHaveCount(0);
  }
  await page.keyboard.press('Escape');

  await page.getByRole('menuitem', { name: 'File', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'Canvas Properties…', exact: true })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /Edit as Video/ })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /Import Media/ })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /Import Design File/ })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /Export…/ })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /Format ▶/ })).toHaveCount(0);
  await expect(page.getByRole('menuitem', { name: /Options ▶/ })).toHaveCount(0);
  await page.keyboard.press('Escape');

  await page.getByRole('menuitem', { name: 'Layer', exact: true }).click();
  await page.getByRole('menuitem', { name: /Arrange/ }).hover();
  await expect(page.getByRole('menuitem', { name: /Bring to Front/ })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /Horizontal Centers/ })).toBeVisible();
  await page.keyboard.press('Escape');

  await page.getByRole('menuitem', { name: 'View', exact: true }).click();
  await expect(page.getByRole('menuitemcheckbox', { name: /Snap to Guides/ })).toBeVisible();
  await page.keyboard.press('Escape');

  await page.getByRole('menuitem', { name: 'Select', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: /^All/ })).toContainText('Ctrl + A');
  await expect(page.getByRole('menuitem', { name: /Select All Layers/ })).toHaveCount(0);
  await page.keyboard.press('Escape');

  await page.getByRole('menuitem', { name: 'Edit', exact: true }).click();
  const selectAll = page.getByRole('menuitem', { name: /Select All Layers/ });
  await expect(selectAll).toContainText('Alt + Ctrl + A');
  await selectAll.click();
  await page.getByRole('tab', { name: 'Layers', exact: true }).click();
  await expect(page.locator('[data-element-id="body-copy"]')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[data-element-id="drop-target"]')).toHaveAttribute('aria-selected', 'true');

  await page.getByRole('menuitem', { name: 'Edit', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Deselect Layers', exact: true }).click();
  await expect(page.locator('[data-element-id="body-copy"]')).toHaveAttribute('aria-selected', 'false');
  await expect(page.locator('[data-element-id="drop-target"]')).toHaveAttribute('aria-selected', 'false');

  const canvas = page.getByRole('application', { name: 'Design canvas' });
  await canvas.press('Control+Alt+a');
  await expect(page.locator('[data-element-id="body-copy"]')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[data-element-id="drop-target"]')).toHaveAttribute('aria-selected', 'true');
  await canvas.press('Escape');
  await expect(page.locator('[data-element-id="body-copy"]')).toHaveAttribute('aria-selected', 'false');

  await canvas.press('Control+k');
  await page.getByPlaceholder('Type a command...').fill('Select All Layers');
  const paletteCommand = page.getByRole('button', { name: /Select All Layers/ });
  await expect(paletteCommand).toContainText('Alt + Ctrl + A');
  await paletteCommand.click();
  await expect(page.locator('[data-element-id="body-copy"]')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[data-element-id="drop-target"]')).toHaveAttribute('aria-selected', 'true');

  await page.getByRole('menuitem', { name: 'Help', exact: true }).click();
  await page.getByRole('menuitem', { name: /Keyboard Shortcuts/ }).click();
  await expect(page.getByText('Ctrl + Z', { exact: true })).toBeVisible();
  await expect(page.getByText('Alt + Ctrl + A', { exact: true })).toBeVisible();
  await expect(page.getByText('⌘Z', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Close', exact: true }).last().click();

  await page.locator('[data-element-id="drop-target"]').click();
  await page.getByRole('tab', { name: 'Inspector', exact: true }).click();
  await page.getByRole('tab', { name: 'AI Tools', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Remove Background', exact: true })).toBeVisible();
});

test('macOS menus and palette show Command while Meta+K still opens the palette', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'platform', {
      configurable: true,
      get: () => 'MacIntel',
    });
  });
  await installMocks(page);
  await openDesigner(page);

  await page.getByRole('menuitem', { name: 'File', exact: true }).click();
  await expect(page.getByText('⌘S', { exact: true })).toBeVisible();
  await expect(page.getByText('Ctrl + S', { exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');

  await page.getByRole('application', { name: 'Design canvas' }).press('Meta+k');
  await page.getByPlaceholder('Type a command...').fill('Save');
  await expect(page.getByText('⌘S', { exact: true })).toBeVisible();
  await expect(page.getByText('Ctrl + S', { exact: true })).toHaveCount(0);
});

test('right-click layer selection and floating Crop target only the chosen image', async ({ page }) => {
  const cropDoc = structuredClone(initialDoc);
  Object.assign(cropDoc.outputs[0].children[1], {
    naturalWidth: 400,
    naturalHeight: 300,
    crop: { x: 0, y: 0, width: 400, height: 300 },
  });
  const state = await installMocks(page, cropDoc);
  await openDesigner(page);
  await page.getByRole('tab', { name: 'Layers', exact: true }).click();

  const textPoint = await contextMenuCanvasPoint(page, 100, 60);
  await page.mouse.click(textPoint.x, textPoint.y, { button: 'right' });
  await page.getByTestId('designer-context-menu').getByRole('button', { name: 'Select All Layers' }).click();
  await expect(page.locator('[data-element-id="body-copy"]')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[data-element-id="drop-target"]')).toHaveAttribute('aria-selected', 'true');

  await page.mouse.click(textPoint.x, textPoint.y, { button: 'right' });
  await page.getByTestId('designer-context-menu').getByRole('button', { name: 'Deselect Layers' }).click();
  await expect(page.locator('[data-element-id="body-copy"]')).toHaveAttribute('aria-selected', 'false');
  await expect(page.locator('[data-element-id="drop-target"]')).toHaveAttribute('aria-selected', 'false');

  const originalText = structuredClone(initialDoc.outputs[0].children[0]);
  await page.locator('[data-element-id="drop-target"]').click();
  await page.getByRole('button', { name: 'Crop', exact: true }).click();
  await expect(page.getByTestId('crop-actions')).toBeVisible();
  await page.getByRole('combobox', { name: 'Ratio', exact: true }).selectOption('16:9');
  const savesBeforeCancel = state.saveDocs.length;
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByTestId('crop-actions')).toHaveCount(0);
  expect(state.saveDocs).toHaveLength(savesBeforeCancel);

  await page.getByRole('button', { name: 'Crop', exact: true }).click();
  const commitRatio = page.getByRole('combobox', { name: 'Ratio', exact: true });
  await commitRatio.selectOption('16:9');
  await expect(commitRatio).toHaveValue('16:9');
  await page.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  }));
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(page.getByTestId('crop-actions')).toHaveCount(0);
  await page.keyboard.press('Control+s');
  await expect.poll(() => state.saveDocs.length).toBeGreaterThan(savesBeforeCancel);

  const saved = state.saveDocs.at(-1) as any;
  const cropped = saved.outputs[0].children.find((child: any) => child.id === 'drop-target');
  expect(cropped.crop.width / cropped.crop.height).toBeCloseTo(16 / 9, 8);
  expect(saved.outputs[0].children.find((child: any) => child.id === 'body-copy')).toMatchObject(originalText);
});

test('desktop and mobile share eight tool groups, member access, and actionable hints', async ({ page }) => {
  await installMocks(page);
  await openDesigner(page);
  const rail = page.getByRole('toolbar', { name: 'Tools', exact: true });
  await expect(rail.locator('[data-tooltip-content*=" — "]')).toHaveCount(8);
  await expect(page.getByRole('button', { name: 'Crop (C)', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Gradient (G)', exact: true })).toHaveCount(0);

  await page.getByRole('button', { name: 'Rectangular Marquee (M)', exact: true }).hover();
  await expect(page.locator('#tooltip')).toContainText('Drag from grey canvas space');
  await page.getByRole('button', { name: 'Blur (R)', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: /Burn/ }).click();
  await expect(page.getByRole('button', { name: 'Burn (O)', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Blur (R)', exact: true })).toHaveCount(0);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Tools', exact: true }).click();
  await page.getByRole('button', { name: 'Show Retouch tools', exact: true }).click();
  const mobileBurn = page.getByRole('button', { name: 'Burn O', exact: true });
  await expect(mobileBurn).toHaveAttribute('aria-pressed', 'true');
  await expect(mobileBurn).toHaveAttribute('data-tooltip-content', /darken pixels/);
  await page.getByRole('button', { name: 'Show Select tools', exact: true }).click();
  await page.getByRole('button', { name: /Quick Selection/ }).click();
  await expect(page.getByRole('button', { name: /Quick Selection/ }).first()).toHaveAttribute('aria-pressed', 'true');
});

test('Gradient setup targets only the dragged layer with Cancel, saved Apply, and one Undo', async ({ page }) => {
  const doc = structuredClone(initialDoc) as any;
  doc.outputs[0].children.push({
    id: 'gradient-shape', type: 'shape', shape: 'rect', x: 40, y: 140, width: 160, height: 100,
    rotation: 0, opacity: 1, locked: false, hidden: false, fill: '#112233',
  });
  const state = await installMocks(page, doc);
  await openDesigner(page);
  await selectEditingLayer(page, 'body-copy');
  await page.getByRole('application', { name: 'Design canvas' }).press('g');
  await expect(page.getByText('Choose colors and stops, then drag across a supported layer.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Add stop', exact: true }).click();
  await page.getByRole('button', { name: 'Colors and stops', exact: true }).click();
  // Collapsing the stops editor changes the tool-options height, which resizes
  // and re-fits the canvas. Wait for that layout to settle before mapping the
  // drag, and derive both ends from the same stage box (a mid-gesture re-measure
  // used to mix two coordinate spaces and miss the shape entirely).
  await expect(page.getByTestId('gradient-editor')).toHaveCount(0);
  const canvas = await fittedCanvas(page);

  const drag = async () => {
    const start = canvas.point(50, 150);
    const end = canvas.point(180, 160);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(end.x, end.y, { steps: 8 });
    await page.mouse.up();
  };
  await drag();
  await expect(page.getByTestId('gradient-actions')).toBeVisible();
  expect(state.doc.outputs[0].children.find((child: any) => child.id === 'gradient-shape').fillGradient).toBeUndefined();
  const savesBeforeCancel = state.saveDocs.length;
  await page.getByTestId('gradient-actions').getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByTestId('gradient-actions')).toHaveCount(0);
  expect(state.doc.outputs[0].children.find((child: any) => child.id === 'gradient-shape').fillGradient).toBeUndefined();
  expect(state.saveDocs).toHaveLength(savesBeforeCancel);

  await drag();
  await page.getByTestId('gradient-actions').getByRole('button', { name: 'Apply', exact: true }).click();
  await expect.poll(() => state.doc.outputs[0].children.find((child: any) => child.id === 'gradient-shape').fillGradient?.stops?.length).toBe(3);
  expect(state.doc.outputs[0].children.find((child: any) => child.id === 'body-copy').fillGradient).toBeUndefined();
  await page.getByRole('application', { name: 'Design canvas' }).press('Control+s');
  await expect.poll(() => state.saveDocs.length).toBeGreaterThan(savesBeforeCancel);
  const saved = state.saveDocs.at(-1) as any;
  expect(saved.outputs[0].children.find((child: any) => child.id === 'gradient-shape').fillGradient.stops).toHaveLength(3);
  expect(saved.outputs[0].children.find((child: any) => child.id === 'body-copy').fillGradient).toBeUndefined();

  await page.getByRole('button', { name: /^Undo \(/ }).click();
  await expect.poll(() => state.doc.outputs[0].children.find((child: any) => child.id === 'gradient-shape').fillGradient).toBeUndefined();
  });

test('desktop workspace overflow stays mouse reachable at 1280px and 1440px', async ({ page }) => {
  await installMocks(page);
  await openDesigner(page);

  const tabNames: WorkspaceTabName[] = ['Inspector', 'Layers', 'Elements', 'Brand', 'AI'];
  for (const width of [1280, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    for (const name of ['Brand', 'AI', 'Elements', 'Inspector'] as const) {
      await selectWorkspaceTab(page, name);
      await expect(page.locator(`[data-workspace-panel="${name.toLowerCase()}"]`)).toBeVisible();
      const inlineNames = name === 'Brand' || name === 'AI'
        ? ['Inspector', 'Layers', name]
        : ['Inspector', 'Layers', 'Elements'];
      for (const tabName of tabNames) {
        const tab = page.getByRole('tab', { name: tabName, exact: true });
        if (!inlineNames.includes(tabName)) {
          await expect(tab).toBeHidden();
          continue;
        }
        await expect(tab).toBeVisible();
        await expect(tab).toHaveAttribute('aria-selected', String(tabName === name));
        const geometry = await tab.evaluate((element) => {
          const bounds = element.getBoundingClientRect();
          const track = element.closest('[data-slot="tabs-track"]')!.getBoundingClientRect();
          return {
            fits: bounds.left >= track.left - 1 && bounds.right <= track.right + 1,
            left: bounds.left,
            right: bounds.right,
            trackLeft: track.left,
            trackRight: track.right,
          };
        });
        expect(geometry.fits, `${width}px ${tabName}: ${JSON.stringify(geometry)}`).toBe(true);
      }
    }

    await selectWorkspaceTab(page, 'Elements');
    const elements = page.locator('[data-workspace-panel="elements"]');
    const assetTypes = elements.getByRole('tablist', { name: 'Asset types' });
    for (const category of ['Photos', 'Videos', 'Vectors', 'Icons', 'Stickers', 'Audio']) {
      await expect(assetTypes.getByRole('tab', { name: category, exact: true })).toBeVisible();
    }
    expect(await assetTypes.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    const rowTops = await assetTypes.getByRole('tab').evaluateAll((tabs) =>
      tabs.map((tab) => Math.round(tab.getBoundingClientRect().top))
    );
    expect(new Set(rowTops).size).toBeGreaterThan(1);
  }

  const hide = page.getByRole('button', { name: 'Hide panel', exact: true });
  await expect(hide).toHaveAttribute('data-tooltip-content', 'Hide panel');
  await hide.hover();
  await expect(page.locator('#tooltip')).toContainText('Hide panel');
  await expect(page.locator('#tooltip')).toBeVisible();
  await hide.click();
  await page.getByRole('button', { name: 'Expand properties panel', exact: true }).click();
  await expect(page.locator('[data-workspace-panel="elements"]')).toBeVisible();
});

test('Layers selection stays sticky and desktop workspace preferences survive reload', async ({ page }) => {
  const state = await installMocks(page);
  await openDesigner(page);
  await page.getByRole('tab', { name: 'Layers', exact: true }).click();
  await page.locator('[data-element-id="body-copy"]').click();
  await expect(page.locator('[data-workspace-panel="layers"]')).toBeVisible();
  await page.locator('[data-element-id="drop-target"]').click({ modifiers: ['Control'] });
  await expect(page.locator('[data-element-id="body-copy"]')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[data-element-id="drop-target"]')).toHaveAttribute('aria-selected', 'true');

  await page.locator('[data-element-id="body-copy"]').dblclick();
  const rename = page.locator('[data-element-id="body-copy"] input');
  await expect(rename).toBeVisible();
  await rename.fill('Renamed body copy');
  await rename.press('Enter');
  await expect(rename).toHaveCount(0);
  await expect(page.locator('[data-workspace-panel="layers"]')).toBeVisible();
  await expect.poll(() => state.doc.outputs[0].children[0].name).toBe('Renamed body copy');

  await selectWorkspaceTab(page, 'AI');
  await expect.poll(() => page.evaluate(() =>
    JSON.parse(localStorage.getItem('designer-workspace-panel-e2e-org') || '{}').activeTab
  )).toBe('ai');
  await page.reload();
  await expect(page.locator('[data-workspace-panel="ai"]')).toBeVisible();

  await page.getByRole('button', { name: 'Hide panel', exact: true }).click();
  await expect.poll(() => page.evaluate(() =>
    JSON.parse(localStorage.getItem('designer-workspace-panel-e2e-org') || '{}').collapsed
  )).toBe(true);
  await page.reload();
  await expect(page.locator('[data-workspace-panel="ai"]')).toBeHidden();
  await page.getByRole('button', { name: 'Expand properties panel', exact: true }).click();
  await expect(page.locator('[data-workspace-panel="ai"]')).toBeVisible();
});

test('AI results survive tab and collapse changes without another request', async ({ page }) => {
  const state = await installMocks(page);
  await openDesigner(page);
  await selectWorkspaceTab(page, 'AI');
  await page.getByPlaceholder('Describe the image...').fill('A non-paid mocked result');
  await page.getByRole('button', { name: 'Generate', exact: true }).click();
  await expect(page.getByAltText('Paid generation result')).toBeVisible();
  expect(state.generationCalls).toBe(1);

  await selectWorkspaceTab(page, 'Brand');
  await expect(page.getByAltText('Paid generation result')).toBeHidden();
  await page.getByRole('button', { name: 'Hide panel', exact: true }).click();
  await page.getByRole('button', { name: 'Expand properties panel', exact: true }).click();
  await selectWorkspaceTab(page, 'AI');
  await expect(page.getByAltText('Paid generation result')).toBeVisible();
  expect(state.generationCalls).toBe(1);
});

test('Layers keeps labeled actions visible through long-list scrolling, grouping, multi-select, rename, and masks', async ({ page }) => {
  const state = await installMocks(page, longLayersDoc);
  await openDesigner(page);
  await page.getByRole('tab', { name: 'Layers', exact: true }).click();
  const panel = page.locator('[data-workspace-panel="layers"]');
  const actions = panel.locator('[data-layers-actions]');
  await expect(actions).toBeVisible();
  for (const label of ['New', 'Group', 'Mask', 'Effects', 'Adjust', 'Clip', 'Delete']) {
    const control = actions.getByRole('button', { name: label, exact: true });
    await expect(control).toBeVisible();
    await expect(control).toHaveAttribute('data-tooltip-id', 'tooltip');
  }
  await expect(actions.getByRole('button', { name: 'New', exact: true }))
    .toHaveAttribute('data-tooltip-content', /Add a transparent layer/);
  const initialActionsBox = await actions.boundingBox();

  const body = panel.locator('[data-element-id="body-copy"]');
  await body.scrollIntoViewIfNeeded();
  await expect(body).toBeVisible();
  await expect(actions).toBeVisible();
  expect((await actions.boundingBox())?.y).toBe(initialActionsBox?.y);

  await body.click();
  await panel.locator('[data-element-id="drop-target"]').click({ modifiers: ['Control'] });
  await expect(body).toHaveAttribute('aria-selected', 'true');
  await expect(panel.locator('[data-element-id="drop-target"]')).toHaveAttribute('aria-selected', 'true');
  await expect(actions.getByRole('button', { name: 'Group', exact: true }))
    .toHaveAttribute('data-tooltip-content', /Ctrl or Cmd \+ G/);
  await actions.getByRole('button', { name: 'Group', exact: true }).click();
  const firstGroup = panel.getByText('Group 1', { exact: true });
  await expect(firstGroup).toBeVisible();
  await expect(panel.locator('[data-layer-row][aria-selected="true"]').filter({ hasText: 'Group 1' }))
    .toHaveClass(/border-dashed/);

  await actions.getByRole('button', { name: 'Group', exact: true }).click();
  const secondGroupRow = panel.locator('[data-layer-row][aria-selected="true"]').filter({ hasText: 'Group 2' });
  await expect(secondGroupRow).toBeVisible();
  await secondGroupRow.dblclick();
  const rename = panel.locator('[data-layer-row] input');
  await expect(rename).toBeVisible();
  await rename.fill('Campaign group');
  await rename.press('Enter');
  await expect(panel.getByText('Campaign group', { exact: true })).toBeVisible();

  const mask = panel.getByRole('button', { name: 'Image 1 mask', exact: true });
  await mask.click();
  await expect(mask).toHaveAttribute('aria-pressed', 'true');

  const savesBefore = state.saveDocs.length;
  await page.getByRole('textbox', { name: 'Design name' }).click();
  await page.keyboard.press('Control+s');
  await expect.poll(() => state.saveDocs.length).toBeGreaterThan(savesBefore);
  const savedChildren = (state.saveDocs.at(-1) as any).outputs[0].children;
  const outer = savedChildren.find((child: any) => child.name === 'Campaign group');
  const inner = savedChildren.find((child: any) => child.name === 'Group 1');
  expect(outer.type).toBe('group');
  expect(inner.parentId).toBe(outer.id);
  expect(savedChildren.filter((child: any) => child.parentId === inner.id).map((child: any) => child.id).sort())
    .toEqual(['body-copy', 'drop-target']);
  expect(savedChildren.every((child: any) => !Array.isArray(child.children))).toBe(true);
});

test('Layers shows lock state and provides guarded per-row delete', async ({ page }) => {
  await installMocks(page, longLayersDoc);
  await openDesigner(page);
  await page.getByRole('tab', { name: 'Layers', exact: true }).click();
  const panel = page.locator('[data-workspace-panel="layers"]');
  const locked = panel.locator('[data-element-id="locked-logo"]');
  await expect(locked).toHaveAttribute('data-locked', 'true');
  await expect(locked.getByText('Locked', { exact: true })).toBeVisible();
  const lockedDelete = locked.getByRole('button', { name: 'Delete Locked logo', exact: true });
  await expect(lockedDelete).toHaveAttribute('aria-disabled', 'true');
  await lockedDelete.click({ force: true });
  await expect(locked).toBeVisible();

  await locked.getByRole('button', { name: 'Unlock layer', exact: true }).click();
  await expect(locked).not.toHaveAttribute('data-locked', 'true');
  await expect(lockedDelete).toHaveAttribute('aria-disabled', 'false');
  await lockedDelete.click();
  await expect(panel.locator('[data-element-id="locked-logo"]')).toHaveCount(0);

  const removable = panel.locator('[data-element-id="long-36"]');
  await removable.getByRole('button', { name: 'Delete Layer 36', exact: true }).click();
  await expect(removable).toHaveCount(0);
});

test('mobile Layers keeps its actions and row controls available while the list scrolls', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installMocks(page, longLayersDoc);
  await openDesigner(page);
  await page.getByRole('menuitem', { name: 'More menus', exact: true }).click();
  const layersMenuItem = page.getByRole('menuitem', { name: 'Layers', exact: true });
  await layersMenuItem.focus();
  await layersMenuItem.press('Enter');
  // MobileWorkspaceSheet renders the mobile Layers sheet as a named <section>
  // (region), not a dialog.
  const panel = page.getByRole('region', { name: 'Layers', exact: true });
  const actions = panel.locator('[data-layers-actions]');
  await expect(actions).toBeVisible();
  const panelBox = await panel.boundingBox();
  expect(panelBox!.x).toBeGreaterThanOrEqual(0);
  expect(panelBox!.x + panelBox!.width).toBeLessThanOrEqual(390);
  const initialActionsBox = await actions.boundingBox();

  const body = panel.locator('[data-element-id="body-copy"]');
  await body.scrollIntoViewIfNeeded();
  await expect(body).toBeVisible();
  await expect(actions).toBeVisible();
  expect((await actions.boundingBox())?.y).toBe(initialActionsBox?.y);
  await body.click();
  await panel.locator('[data-element-id="drop-target"]').click({ modifiers: ['Control'] });
  await actions.getByRole('button', { name: 'Group', exact: true }).click();
  await expect(panel.getByText('Group 1', { exact: true })).toBeVisible();

  await actions.getByRole('button', { name: 'New', exact: true }).click();
  await expect(panel.getByText('Solid Fill 1', { exact: true })).toBeVisible();
  const removable = panel.locator('[data-element-id="long-36"]');
  await removable.scrollIntoViewIfNeeded();
  await expect(actions).toBeVisible();
  await removable.getByRole('button', { name: 'Delete Layer 36', exact: true }).click();
  await expect(removable).toHaveCount(0);
});

test('mobile keeps Inspector and Brand in sheets instead of desktop tabs', async ({ page }) => {
  await installMocks(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await openDesigner(page);
  await expect(page.getByRole('region', { name: 'Canvas', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Inspector', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Canvas', exact: true })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Layers', exact: true })).toHaveCount(0);

  await page.getByRole('button', { name: 'Tools', exact: true }).click();
  await page.getByRole('button', { name: 'Brand', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Brand', exact: true })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'AI', exact: true })).toHaveCount(0);
  await page.getByRole('region', { name: 'Brand', exact: true })
    .getByRole('button', { name: 'Collapse panel', exact: true }).click();

  const moreMenus = page.getByRole('menuitem', { name: 'More menus', exact: true });
  const layersItem = page.getByRole('menuitem', { name: 'Layers', exact: true });
  await moreMenus.click();
  await expect(moreMenus).toHaveAttribute('aria-expanded', 'true');
  // Hovering a section label inside the single mobile overflow sheet must not
  // close the sheet before the Layers click lands.
  await page.getByRole('menu').getByText('Insert', { exact: true }).hover();
  await expect(moreMenus).toHaveAttribute('aria-expanded', 'true');
  // Wait for the item explicitly rather than relying on the click's own
  // actionability check (KAN-301).
  await expect(layersItem).toBeVisible();
  await layersItem.click();
  await expect(page.getByRole('region', { name: 'Layers', exact: true })).toBeVisible();
  await moreMenus.click();
  // The overflow must be fully settled after the first open/close cycle before
  // the second toggle.
  await expect(moreMenus).toHaveAttribute('aria-expanded', 'true');
  await expect(layersItem).toBeVisible();
  await layersItem.click();
  await expect(page.getByRole('region', { name: 'Layers', exact: true })).toHaveCount(0);
});

test('narrow Designer enters immersive mode and sheets overlay an invariant canvas', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 800 });
  const portraitDoc: any = structuredClone(initialDoc);
  portraitDoc.outputs[0] = {
    ...portraitDoc.outputs[0],
    name: 'IG Portrait',
    width: 1080,
    height: 1350,
  };
  const state = await installMocks(page, portraitDoc);
  await openDesigner(page);

  const surface = page.locator('[data-designer-surface]');
  await expect(surface).toHaveCSS('position', 'fixed');
  const surfaceBox = await surface.boundingBox();
  expect(surfaceBox).toMatchObject({ x: 0, y: 0, width: 720, height: 800 });
  const isCovered = (locator: Locator) => locator.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return hit !== element && !element.contains(hit);
  });
  expect(await isCovered(page.getByRole('heading', { name: 'Media', exact: true }))).toBe(true);
  expect(await isCovered(page.getByRole('navigation', { name: 'Media tools', exact: true }))).toBe(true);
  await expect(page.getByRole('menuitem', { name: 'File', exact: true })).toBeHidden();
  await expect(page.getByRole('menuitem', { name: 'More menus', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Undo (Ctrl+Z)', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Redo (Ctrl+Shift+Z)', exact: true })).toBeVisible();
  const nameBox = await page.getByRole('textbox', { name: 'Design name' }).boundingBox();
  expect(nameBox!.width).toBeGreaterThan(110);

  const zoomLabel = page.getByRole('button', { name: 'Zoom out' }).locator('xpath=following-sibling::span[1]');
  const readZoom = async () => Number.parseInt((await zoomLabel.textContent()) || '0', 10);
  await expect.poll(readZoom).toBeGreaterThanOrEqual(40);
  const initialZoom = await readZoom();
  const stage = page.locator('.konva-stage').first();
  const initialStageBox = await stage.boundingBox();
  expect(initialStageBox).not.toBeNull();
  expect(initialStageBox!.height / 1350 * 0.85).toBeGreaterThanOrEqual(0.4);

  await page.getByRole('button', { name: 'Tools', exact: true }).click();
  const tools = page.getByRole('region', { name: 'Tools', exact: true });
  await expect(tools).toBeVisible();
  expect((await tools.boundingBox())!.height).toBeLessThanOrEqual(400);
  expect(await readZoom()).toBe(initialZoom);
  expect(await stage.boundingBox()).toEqual(initialStageBox);

  await tools.getByRole('button', { name: 'Expand', exact: true }).click();
  expect((await tools.boundingBox())!.height).toBeGreaterThan(400);
  await tools.getByRole('button', { name: 'Half', exact: true }).click();
  expect((await tools.boundingBox())!.height).toBeLessThanOrEqual(400);
  expect(await readZoom()).toBe(initialZoom);

  await tools.getByRole('button', { name: 'Rectangle', exact: true }).click();
  const docBeforeDismiss = JSON.stringify(state.doc);
  await stage.click({ position: { x: initialStageBox!.width / 2, y: 40 } });
  await expect(tools).toHaveCount(0);
  expect(JSON.stringify(state.doc)).toBe(docBeforeDismiss);
  expect(await readZoom()).toBe(initialZoom);

  await page.getByRole('button', { name: 'Inspector', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Canvas', exact: true })).toBeVisible();
  expect(await readZoom()).toBe(initialZoom);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('region', { name: 'Canvas', exact: true })).toHaveCount(0);
  await expect(surface).toHaveCSS('position', 'fixed');

  await page.getByRole('button', { name: 'Tools', exact: true }).click();
  await tools.getByRole('button', { name: 'Brand', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Brand', exact: true })).toBeVisible();
  await expect(tools).toHaveCount(0);
  await page.getByRole('menuitem', { name: 'More menus', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Layers', exact: true }).click();
  const layers = page.getByRole('region', { name: 'Layers', exact: true });
  await expect(layers).toBeVisible();
  await expect(page.getByRole('region', { name: 'Brand', exact: true })).toHaveCount(0);
  await layers.getByRole('button', { name: 'Expand', exact: true }).click();
  await expect(layers).toHaveClass(/h-\[65dvh\]/);
  await stage.click({ position: { x: initialStageBox!.width / 2, y: 40 } });
  await expect(layers).toHaveCount(0);
  expect(JSON.stringify(state.doc)).toBe(docBeforeDismiss);
  expect(await readZoom()).toBe(initialZoom);

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('button', { name: 'Export', exact: true })).toBeInViewport();
  await expect(page.getByRole('textbox', { name: 'Design name' })).toBeVisible();
  await page.setViewportSize({ width: 760, height: 850 });
  await expect.poll(readZoom).not.toBe(initialZoom);
  await page.getByRole('button', { name: 'Back to designs', exact: true }).click();
  await expect(page.getByText('Start a design', { exact: true })).toBeVisible();
  await expect(surface).not.toHaveCSS('position', 'fixed');
});

test('wide Designer keeps desktop chrome and manual fullscreen', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await installMocks(page);
  await openDesigner(page);

  const surface = page.locator('[data-designer-surface]');
  await expect(surface).not.toHaveCSS('position', 'fixed');
  await expect(page.getByRole('menuitem', { name: 'File', exact: true })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'More menus', exact: true })).toBeHidden();
  await expect(page.locator('[data-workspace-panel="inspector"]')).toBeVisible();

  await page.getByRole('button', { name: 'Enter full screen', exact: true }).click();
  await expect(surface).toHaveCSS('position', 'fixed');
  await page.getByRole('button', { name: 'Exit full screen', exact: true }).click();
  await expect(surface).not.toHaveCSS('position', 'fixed');
});

test('font-size shortcuts respect selection, text focus, bounds and help', async ({ page }) => {
  const state = await installMocks(page);
  await openDesigner(page);
  await editText(page);
  await page.locator('[data-text-editor-id="body-copy"]').press('Escape');
  await page.getByRole('application', { name: 'Design canvas' }).press('Control+Shift+>');
  await expect.poll(() => state.doc.outputs[0].children[0].fontSize).toBe(33);
  await expect.poll(() => state.doc.outputs[0].children[0].height).toBe(40);

  await page.getByRole('textbox', { name: 'Design name' }).press('Control+Shift+>');
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(state.doc.outputs[0].children[0].fontSize).toBe(33);
  await page.getByRole('application', { name: 'Design canvas' }).evaluate((canvas) => {
    canvas.dispatchEvent(new KeyboardEvent('keydown', {
      key: '<', code: 'IntlBackslash', ctrlKey: true, shiftKey: false,
      bubbles: true, cancelable: true,
    }));
  });
  await expect.poll(() => state.doc.outputs[0].children[0].fontSize).toBe(32);
  await page.getByRole('application', { name: 'Design canvas' }).evaluate((canvas) => {
    canvas.dispatchEvent(new KeyboardEvent('keydown', {
      key: '.', code: 'Period', ctrlKey: true, shiftKey: true,
      bubbles: true, cancelable: true,
    }));
  });
  await expect.poll(() => state.doc.outputs[0].children[0].fontSize).toBe(33);
  await page.getByRole('application', { name: 'Design canvas' }).press('Control+Shift+<');
  await expect.poll(() => state.doc.outputs[0].children[0].fontSize).toBe(32);

  await page.getByRole('menuitem', { name: 'Help', exact: true }).click();
  await page.getByRole('menuitem', { name: /Keyboard Shortcuts/ }).click();
  await expect(page.getByText('Increase font size', { exact: true })).toBeVisible();
  await expect(page.getByText('Decrease font size', { exact: true })).toBeVisible();
});

test('direct drops replace, blank drops insert, and Shift forces insertion over targets', async ({ page }) => {
  const state = await installMocks(page);
  await openDesigner(page);
  await dropPng(page, 350, 350);
  await expect.poll(() => state.uploads).toBe(1);
  await expect.poll(() => state.doc.outputs[0].children.length).toBe(3);
  expect(state.doc.outputs[0].children[1].fileId).toBe('old-image-file');
  await page.getByRole('button', { name: 'Undo (Ctrl+Z)', exact: true }).click();
  await expect.poll(() => state.doc.outputs[0].children.length).toBe(2);

  await dragImageFile(page, 120, 260, { eventName: 'dragover' });
  const preview = page.locator('[data-drop-mode="replace"]');
  await expect(preview).toHaveText('Drop to replace');
  const stageBox = await page.locator('.konva-stage').first().boundingBox();
  const previewBox = await preview.boundingBox();
  expect(stageBox).not.toBeNull();
  expect(previewBox).not.toBeNull();
  const scale = Math.min(stageBox!.width / 400, stageBox!.height / 400) * 0.85;
  const outputX = (stageBox!.width - 400 * scale) / 2;
  const outputY = (stageBox!.height - 400 * scale) / 2;
  expect(previewBox!.x).toBeCloseTo(stageBox!.x + outputX + 40 * scale, 0);
  expect(previewBox!.y).toBeCloseTo(stageBox!.y + outputY + 200 * scale, 0);
  expect(previewBox!.width).toBeCloseTo(160 * scale, 0);
  expect(previewBox!.height).toBeCloseTo(120 * scale, 0);

  await dropPng(page, 120, 260);
  await expect.poll(() => state.uploads).toBe(2);
  await expect.poll(() => state.doc.outputs[0].children[1].fileId).toBe('dropped-file-2');
  expect(state.doc.outputs[0].children).toHaveLength(2);
  expect(state.doc.outputs[0].children[1]).toMatchObject({
    x: 40, y: 200, width: 160, height: 120,
    naturalWidth: 1, naturalHeight: 1,
    crop: { x: 0, y: 0, width: 1, height: 1 },
    fitMode: 'cover', focalPoint: { x: 0.25, y: 0.75 },
  });

  await page.getByRole('button', { name: 'Undo (Ctrl+Z)', exact: true }).click();
  await expect.poll(() => state.doc.outputs[0].children[1].fileId).toBe('old-image-file');
  await dragImageFile(page, 120, 260, { eventName: 'dragover', shiftKey: true });
  await expect(page.locator('[data-drop-mode="insert"]')).toBeVisible();
  await dropPng(page, 120, 260, false, true);
  await expect.poll(() => state.uploads).toBe(3);
  await expect.poll(() => state.doc.outputs[0].children.length).toBe(3);
  expect(state.doc.outputs[0].children[1].fileId).toBe('old-image-file');
});

async function openImagePicker(page: Page) {
  await page.getByRole('menuitem', { name: 'Insert', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Image…', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Insert image', exact: true })).toBeVisible();
}

async function dragMediaToImage(page: Page, source: Locator) {
  const stageBox = await page.locator('.konva-stage').first().boundingBox();
  const sourceBox = await source.boundingBox();
  expect(stageBox).not.toBeNull();
  expect(sourceBox).not.toBeNull();
  const scale = Math.min(stageBox!.width / 400, stageBox!.height / 400) * 0.85;
  const outputX = (stageBox!.width - 400 * scale) / 2;
  const outputY = (stageBox!.height - 400 * scale) / 2;
  const startX = sourceBox!.x + sourceBox!.width / 2;
  const startY = sourceBox!.y + sourceBox!.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + 16, startY, { steps: 4 });
  await page.mouse.move(
    stageBox!.x + outputX + 120 * scale,
    stageBox!.y + outputY + 260 * scale,
    { steps: 12 }
  );
  await expect(page.getByTestId('media-picker').locator('..')).toHaveClass(/pointer-events-none/);
  await page.mouse.up();
}

test('File Library drag records one successful replacement usage', async ({ page }) => {
  const state = await installMocks(page);
  await openDesigner(page);
  await openImagePicker(page);
  const libraryFile = page.getByRole('button', { name: /library-image\.png/ });
  await expect(libraryFile).toBeVisible();
  await dragMediaToImage(page, libraryFile);

  await expect.poll(() => state.doc.outputs[0].children[1].fileId).toBe('library-image-file');
  expect(state.uploads).toBe(0);
  await expect.poll(() => state.usageEvents).toEqual([
    { fileId: 'library-image-file', action: 'replace', actionId: expect.any(String) },
  ]);
});

test('File Library and Insert Image stock drags replace without uploads or source deletion', async ({ page }) => {
  const state = await installMocks(page);
  await openDesigner(page);
  const openPicker = () => openImagePicker(page);
  const dragToImage = (source: Locator) => dragMediaToImage(page, source);

  await openPicker();
  const libraryFile = page.getByRole('button', { name: /library-image\.png/ });
  await expect(libraryFile).toBeVisible();
  await dragToImage(libraryFile);
  await expect.poll(() => state.doc.outputs[0].children[1].fileId).toBe('library-image-file');
  expect(state.doc.outputs[0].children).toHaveLength(2);
  expect(state.uploads).toBe(0);
  await expect(page.getByRole('dialog', { name: 'Insert image', exact: true })).toHaveCount(0);

  await page.getByRole('button', { name: 'Undo (Ctrl+Z)', exact: true }).click();
  await expect.poll(() => state.doc.outputs[0].children[1].fileId).toBe('old-image-file');
  await openPicker();
  await page.getByRole('tab', { name: 'Stock Photos', exact: true }).click();
  await dragToImage(page.getByRole('button', { name: 'Picker stock photo', exact: true }));
  await expect.poll(() => state.doc.outputs[0].children[1].src).toBe(STOCK_IMAGE_URL);
  expect(state.doc.outputs[0].children).toHaveLength(2);
  expect(state.doc.outputs[0].children[1].fileId).toBeUndefined();
  expect(state.uploads).toBe(0);
  expect(state.deletedFiles).toEqual([]);
  await expect(page.getByRole('dialog', { name: 'Insert image', exact: true })).toHaveCount(0);
});

test('Alt-drop replaces a still clip but never a video clip', async ({ page }) => {
  const state = await installMocks(page, initialVideoDoc);
  await openDesigner(page);
  await dropPng(page, 120, 260, true);
  await expect.poll(() => state.uploads).toBe(1);
  await expect.poll(() => state.doc.outputs[0].tracks[1].clips[0].fileId).toBe('dropped-file-1');
  expect(state.doc.outputs[0].tracks[1].clips[0]).toMatchObject({
    x: 40, y: 200, width: 160, height: 120,
    naturalWidth: 1, naturalHeight: 1,
    crop: { x: 0, y: 0, width: 1, height: 1 },
    fitMode: 'cover', focalPoint: { x: 0.25, y: 0.75 },
  });

  await dropPng(page, 290, 90, true);
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(state.uploads).toBe(1);
  expect(state.doc.outputs[0].tracks[0].clips[0].src).toBe('/video.mp4');

  await page.getByRole('button', { name: 'Undo (Ctrl+Z)', exact: true }).click();
  await expect.poll(() => state.doc.outputs[0].tracks[1].clips[0].fileId).toBe('old-still-file');
});

test('Alt-drop does not modify a locked target', async ({ page }) => {
  const doc = structuredClone(initialDoc);
  doc.outputs[0].children[1].locked = true;
  const state = await installMocks(page, doc);
  await openDesigner(page);
  await dropPng(page, 120, 260, true);

  await expect.poll(() => state.uploads).toBe(1);
  await expect.poll(() => state.doc.outputs[0].children.length).toBe(3);
  expect(state.doc.outputs[0].children[1]).toMatchObject({
    fileId: 'old-image-file', locked: true,
  });
});

test('Alt-drop over an image retains editable SVG import routing', async ({ page }) => {
  const state = await installMocks(page);
  await openDesigner(page);
  await dragImageFile(page, 120, 260, {
    altKey: true,
    type: 'image/svg+xml',
    contents: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#ff0000"/></svg>',
  });

  await expect.poll(() => state.doc.outputs[0].children.length).toBe(3);
  expect(state.uploads).toBe(0);
  expect(state.doc.outputs[0].children[1].fileId).toBe('old-image-file');
  expect(state.doc.outputs[0].children[2].type).toBe('path');
});

test('an undecodable Alt-drop keeps the old target and reports decode failure', async ({ page }) => {
  const state = await installMocks(page);
  state.uploadPath = '/broken-image.png';
  await openDesigner(page);
  await dropPng(page, 120, 260, true);

  await expect.poll(() => state.uploads).toBe(1);
  await expect(page.getByText('Failed to load dropped image', { exact: true })).toBeVisible();
  expect(state.doc.outputs[0].children).toHaveLength(2);
  expect(state.doc.outputs[0].children[1].fileId).toBe('old-image-file');
  expect(state.deletedFiles).toEqual(['dropped-file-1']);
  expect(state.usageEvents).toEqual([]);
});

type SafeZoneSample = { x: number; y: number; expected: 'shaded' | 'clear' };

async function sampleSafeZonePixels(
  page: Page,
  width: number,
  height: number,
  samples: SafeZoneSample[]
) {
  const canvas = page.locator('.konva-stage').first().locator('canvas').first();
  return canvas.evaluate((element, args) => {
    const canvas = element as HTMLCanvasElement;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Safe-zone canvas has no 2d context');
    const bounds = canvas.getBoundingClientRect();
    const scale = Math.min(bounds.width / args.width, bounds.height / args.height) * 0.85;
    const left = (bounds.width - args.width * scale) / 2;
    const top = (bounds.height - args.height * scale) / 2;
    const ratioX = canvas.width / bounds.width;
    const ratioY = canvas.height / bounds.height;

    return args.samples.map((sample) => {
      const x = Math.round((left + sample.x * scale) * ratioX);
      const y = Math.round((top + sample.y * scale) * ratioY);
      const [r, g, b] = context.getImageData(x, y, 1, 1).data;
      const shaded = r >= 250 && g >= 220 && g <= 245 && b >= 220 && b <= 245 && g < r - 5;
      const clear = r >= 250 && g >= 250 && b >= 250;
      return shaded ? 'shaded' : clear ? 'clear' : `${r},${g},${b}`;
    });
  }, { width, height, samples });
}

test('safe zones scale to platform formats and keep the custom guide unshaded', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const output = (id: string, formatId: string, name: string, width: number, height: number) => ({
    id, formatId, name, width, height, background: '#ffffff', children: [],
  });
  const outputs = [
    output('story', 'ig-story', 'Story enlarged', 2118, 3763),
    output('reel', 'ig-reel', 'Reel', 1080, 1920),
    output('tiktok', 'tiktok', 'TikTok', 1080, 1920),
    output('facebook-story', 'fb-story', 'Facebook Story', 1080, 1920),
    output('linkedin-banner', 'linkedin-banner', 'LinkedIn Banner', 1584, 396),
    output('youtube', 'yt-thumbnail', 'YouTube Thumbnail', 1280, 720),
  ];
  const state = await installMocks(page, { version: 13, mode: 'image', outputs });
  await openDesigner(page);
  await page.getByRole('menuitem', { name: 'View', exact: true }).click();
  await page.getByRole('menuitemcheckbox', { name: 'Safe Zones', exact: true }).click();

  const cases: { name: string; width: number; height: number; samples: SafeZoneSample[] }[] = [
    {
      name: 'Story enlarged', width: 2118, height: 3763,
      samples: [
        // Sample the top band right of its label: at this zoom the label's
        // screen-space padding reaches y=20 near the centerline, so a font-size
        // change can antialias the sample onto the label edge.
        { x: 2000, y: 40, expected: 'shaded' },
        { x: 1059, y: 3700, expected: 'shaded' },
        { x: 1059, y: 1800, expected: 'clear' },
      ],
    },
    {
      name: 'Reel', width: 1080, height: 1920,
      samples: [
        { x: 1000, y: 1200, expected: 'shaded' },
        { x: 500, y: 1700, expected: 'shaded' },
        { x: 500, y: 1000, expected: 'clear' },
      ],
    },
    {
      name: 'TikTok', width: 1080, height: 1920,
      samples: [
        { x: 1000, y: 1200, expected: 'shaded' },
        { x: 500, y: 1700, expected: 'shaded' },
        { x: 500, y: 1000, expected: 'clear' },
      ],
    },
    {
      name: 'Facebook Story', width: 1080, height: 1920,
      samples: [
        { x: 1000, y: 50, expected: 'shaded' },
        { x: 900, y: 1850, expected: 'shaded' },
        { x: 500, y: 500, expected: 'clear' },
      ],
    },
    {
      name: 'LinkedIn Banner', width: 1584, height: 396,
      samples: [
        { x: 100, y: 350, expected: 'shaded' },
        { x: 700, y: 100, expected: 'clear' },
      ],
    },
    {
      name: 'YouTube Thumbnail', width: 1280, height: 720,
      samples: [
        { x: 1200, y: 710, expected: 'shaded' },
        { x: 500, y: 300, expected: 'clear' },
      ],
    },
  ];

  for (const item of cases) {
    await page.getByRole('button', { name: `${item.name} ${item.width}×${item.height}`, exact: true }).click();
    await page.getByRole('menuitem', { name: 'View', exact: true }).click();
    await page.getByRole('menuitem', { name: /Fit to Screen/ }).click();
    await expect.poll(
      () => sampleSafeZonePixels(page, item.width, item.height, item.samples),
      { timeout: 15_000 }
    ).toEqual(item.samples.map((sample) => sample.expected));
  }

  state.doc = {
    version: 13,
    mode: 'image',
    outputs: [output('custom', 'custom', 'Custom', 400, 300)],
  };
  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Design name' })).toHaveValue('Editing UX');
  await page.getByRole('menuitem', { name: 'View', exact: true }).click();
  await page.getByRole('menuitemcheckbox', { name: 'Safe Zones', exact: true }).click();
  await page.getByRole('menuitem', { name: 'View', exact: true }).click();
  await page.getByRole('menuitem', { name: /Fit to Screen/ }).click();
  await expect.poll(() => sampleSafeZonePixels(page, 400, 300, [
    { x: 200, y: 150, expected: 'clear' },
  ])).toEqual(['clear']);
});


const contextMenuDoc = {
  version: 13,
  mode: 'image',
  outputs: [{
    id: 'context-menu-output',
    width: 400,
    height: 400,
    background: '#ffffff',
    children: [{
      id: 'shape-one', name: 'Shape one', type: 'shape', shape: 'rect', fill: '#ff0000',
      x: 40, y: 260, width: 120, height: 120,
      rotation: 0, opacity: 1, locked: false, hidden: false,
    }, {
      id: 'shape-two', name: 'Shape two', type: 'shape', shape: 'rect', fill: '#00ff00',
      x: 260, y: 260, width: 120, height: 120,
      rotation: 0, opacity: 1, locked: false, hidden: false,
    }],
  }],
};

async function fitContextMenuCanvas(page: Page) {
  await page.getByRole('menuitem', { name: 'View', exact: true }).click();
  await page.getByRole('menuitem', { name: /Fit to Screen/ }).click();
  await page.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  }));
}

async function contextMenuCanvasPoint(page: Page, x: number, y: number) {
  const stage = await page.locator('.konva-stage').first().boundingBox();
  if (!stage) throw new Error('Canvas has no bounding box');
  const scale = Math.min(stage.width / 400, stage.height / 400) * 0.85;
  return {
    x: stage.x + (stage.width - 400 * scale) / 2 + x * scale,
    y: stage.y + (stage.height - 400 * scale) / 2 + y * scale,
  };
}

async function expectInsideContextMenuViewport(page: Page, locator: Locator) {
  const viewport = page.viewportSize();
  if (!viewport) throw new Error('Viewport is unavailable');
  await expect.poll(async () => {
    const box = await locator.boundingBox();
    if (!box) return false;
    return box.x >= 7 && box.y >= 7 &&
      box.x + box.width <= viewport.width - 7 &&
      box.y + box.height <= viewport.height - 7;
  }).toBe(true);
}

test('context menus scroll to reachable element and canvas actions on a short viewport', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 520 });
  const state = await installMocks(page, contextMenuDoc);
  await openDesigner(page);
  await page.getByRole('button', { name: 'Hide panel', exact: true }).click();
  await fitContextMenuCanvas(page);

  const point = await contextMenuCanvasPoint(page, 320, 320);
  await page.mouse.click(point.x, point.y, { button: 'right' });
  const menu = page.getByTestId('designer-context-menu');
  await expect(menu).toBeVisible();
  await expectInsideContextMenuViewport(page, menu);
  const overflow = await menu.evaluate((element) => ({
    clientHeight: element.clientHeight,
    scrollHeight: element.scrollHeight,
  }));
  expect(overflow.scrollHeight).toBeGreaterThan(overflow.clientHeight);

  const cut = menu.getByRole('button', { name: 'Cut', exact: true });
  const apply = menu.getByRole('button', { name: 'Apply to All Formats', exact: true });
  await expect(cut).toBeFocused();
  await cut.press('Shift+Tab');
  await expect(apply).toBeFocused();
  await apply.press('Enter');
  await expect(menu).toHaveCount(0);
  await expect.poll(() => state.doc.outputs[0].children
    .find((child: any) => child.id === 'shape-two')?.originId).toBe('relink-shape-two');
  expect(state.doc.outputs[0].children.find((child: any) => child.id === 'shape-one')?.originId)
    .toBeUndefined();

  const stage = page.locator('.konva-stage').first();
  await stage.click({ button: 'right', position: { x: 60, y: 150 } });
  await expect(menu).toBeVisible();
  await menu.getByRole('button', { name: 'Add Shape', exact: true }).click();
  await expect.poll(() => state.doc.outputs[0].children.length).toBe(3);
  expect(state.doc.outputs[0].children.filter((child: any) => child.type === 'shape')).toHaveLength(3);

  await stage.click({ button: 'right', position: { x: 60, y: 150 } });
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await stage.click({ button: 'right', position: { x: 60, y: 150 } });
  await expect(menu).toBeVisible();
  await page.getByRole('textbox', { name: 'Design name' }).click();
  await expect(menu).toHaveCount(0);
});

test('Pathfinder flyout stays visible and keyboard accessible after a viewport resize', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 600 });
  const state = await installMocks(page, contextMenuDoc);
  await openDesigner(page);
  await page.getByRole('button', { name: 'Hide panel', exact: true }).click();
  await fitContextMenuCanvas(page);
  await page.getByRole('menuitem', { name: 'Edit', exact: true }).click();
  await page.getByRole('menuitem', { name: /Select All Layers/ }).click();

  const point = await contextMenuCanvasPoint(page, 320, 320);
  await page.mouse.click(point.x, point.y, { button: 'right' });
  const menu = page.getByTestId('designer-context-menu');
  await expect(menu).toBeVisible();
  await expectInsideContextMenuViewport(page, menu);

  const pathfinder = menu.getByRole('button', { name: 'Pathfinder', exact: true });
  await menu.getByRole('button', { name: 'Cut', exact: true }).press('Shift+Tab');
  await page.keyboard.press('Shift+Tab');
  await expect(pathfinder).toBeFocused();
  await expect(pathfinder).toHaveAttribute('aria-expanded', 'true');
  const flyout = page.getByTestId('designer-context-flyout');
  await expect(flyout).toBeVisible();
  await expectInsideContextMenuViewport(page, flyout);
  const triggerBox = await pathfinder.boundingBox();
  const flyoutBox = await flyout.boundingBox();
  if (!triggerBox || !flyoutBox) throw new Error('Pathfinder geometry is unavailable');
  expect(flyoutBox.x + flyoutBox.width).toBeLessThanOrEqual(triggerBox.x + 1);

  const unite = flyout.getByRole('menuitem', { name: 'Unite', exact: true });
  await pathfinder.press('ArrowRight');
  await expect(unite).toBeFocused();
  await unite.press('ArrowLeft');
  await expect(pathfinder).toBeFocused();
  await expect(flyout).toHaveCount(0);
  await pathfinder.press('ArrowRight');
  await expect(unite).toBeFocused();

  await page.setViewportSize({ width: 1050, height: 480 });
  await expectInsideContextMenuViewport(page, menu);
  await expectInsideContextMenuViewport(page, flyout);
  await unite.press('Enter');
  await expect(menu).toHaveCount(0);
  // The fixture's shapes are disjoint, and Unite keeps disjoint regions as
  // separate paths, so both shapes become paths.
  await expect.poll(() => state.doc.outputs[0].children.map((child: any) => child.type))
    .toEqual(['path', 'path']);
});

test('clip context menu duplicates the intended clip without changing another track', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 600 });
  const state = await installMocks(page, initialVideoDoc);
  await openDesigner(page);
  await page.getByRole('button', { name: 'Hide panel', exact: true }).click();
  await page.getByRole('button', { name: 'Collapse timeline', exact: true }).click();
  await fitContextMenuCanvas(page);

  const point = await contextMenuCanvasPoint(page, 120, 260);
  await page.mouse.click(point.x, point.y, { button: 'right' });
  const menu = page.getByTestId('designer-context-menu');
  await expect(menu).toBeVisible();
  await menu.getByRole('button', { name: 'Duplicate', exact: true }).click();

  await expect.poll(() => state.doc.outputs[0].tracks[1].clips.length).toBe(2);
  const source = state.doc.outputs[0].tracks[1].clips.find((clip: any) => clip.id === 'still-clip');
  const duplicate = state.doc.outputs[0].tracks[1].clips.find((clip: any) => clip.id !== 'still-clip');
  expect(source).toBeTruthy();
  expect(duplicate).toMatchObject({ startMs: 5000, endMs: 10000, src: PNG_DATA_URL });
  expect(duplicate.id).not.toBe(source.id);
  expect(state.doc.outputs[0].tracks[0].clips).toHaveLength(1);
  expect(state.doc.outputs[0].tracks[0].clips[0]).toMatchObject({ id: 'video-clip', src: '/video.mp4' });
});


test('generates new design names from the selected format and local date', async ({ page }) => {
  await installMocks(page);

  for (const mode of ['New Photo', 'New Video'] as const) {
    await page.goto('/media/designer');
    await page.getByRole('dialog').getByRole('button', { name: new RegExp(mode) }).click();
    const firstFormat = page.getByRole('dialog').locator('button[aria-pressed]').first();
    const formatTitle = await firstFormat.getAttribute('title');
    await firstFormat.click();
    await page.getByRole('button', { name: 'Create (1)', exact: true }).click();
    const today = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(new Date());
    await expect(page.getByRole('textbox', { name: 'Design name' }))
      .toHaveValue(`${formatTitle!.split(' · ')[0]} · ${today}`);
  }

  await page.goto('/media/designer');
  await page.getByRole('dialog').getByRole('button', { name: /New Photo/ }).click();
  await page.getByRole('button', { name: 'Custom size…', exact: true }).click();
  await page.getByRole('button', { name: 'Create design', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Design name' }))
    .toHaveValue(/^Custom size · [A-Z][a-z]{2} \d{1,2}$/);
});


test('shows an editable title with adjacent save status and persists folder moves', async ({ page }) => {
  const state = await installMocks(page);
  state.folderOptions = [{
    id: 'campaigns-folder', name: 'Campaigns', parentId: null, children: [],
    _count: { files: 0, designs: 0, children: 0 },
  }];
  state.saveDelayMs = 250;
  await openDesigner(page);

  const name = page.getByRole('textbox', { name: 'Design name' });
  const title = name.locator('xpath=../../..');
  await expect(name).toHaveAttribute('spellcheck', 'false');
  await expect(page.getByRole('status', { name: 'Design save status' })).toContainText('Saved');
  const longName = 'Editing UX — the complete spring campaign design name';
  await name.fill(longName);
  await expect(page.getByRole('status', { name: 'Design save status' })).toHaveText('Unsaved changes');
  await expect(name).toHaveAttribute('data-tooltip-content', `${longName} — Click to rename`);

  await name.press('Control+s');
  await expect(page.getByRole('status', { name: 'Design save status' })).toHaveText('Saving…');
  await expect(page.getByRole('status', { name: 'Design save status' })).toHaveText('Saved · just now');

  await page.getByRole('button', { name: 'Move to folder', exact: true }).click();
  const moveDialog = page.getByRole('dialog', { name: 'Move to folder' });
  await moveDialog.getByRole('button', { name: /Campaigns/ }).click();
  await expect(moveDialog).toBeHidden();
  await expect(title.getByText('Campaigns', { exact: true })).toBeVisible();
  expect(state.designFolder).toEqual({ id: 'campaigns-folder', name: 'Campaigns' });

  await page.reload();
  await expect(name).toHaveValue(longName, { timeout: 60_000 });
  await expect(title.getByText('Campaigns', { exact: true })).toBeVisible();
  await expect(page.getByRole('status', { name: 'Design save status' })).toContainText('Saved');
});


test('records, edits, and reloads a custom motion path with easing and Undo', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const state = await installMocks(page, initialVideoDoc);
  await openDesigner(page);
  const stage = page.locator('.konva-stage').first();
  const box = await stage.boundingBox();
  if (!box) throw new Error('Canvas has no bounding box');
  const scale = Math.min(box.width / 400, box.height / 400) * 0.85;
  const offsetX = (box.width - 400 * scale) / 2;
  const offsetY = (box.height - 400 * scale) / 2;
  const point = (x: number, y: number) => ({
    x: box.x + offsetX + x * scale,
    y: box.y + offsetY + y * scale,
  });

  await stage.click({ position: { x: offsetX + 290 * scale, y: offsetY + 90 * scale } });
  const record = page.getByRole('button', { name: 'Record motion path', exact: true });
  await record.scrollIntoViewIfNeeded();
  await record.click();

  const start = point(290, 90);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (const [x, y] of [[300, 180], [160, 240], [300, 300]]) {
    const next = point(x, y);
    await page.mouse.move(next.x, next.y, { steps: 8 });
    await page.waitForTimeout(60);
  }
  await page.mouse.up();

  await expect.poll(() => state.doc.outputs[0].tracks[0].clips[0].motionPath?.points.length).toBeGreaterThanOrEqual(3);
  expect(state.doc.version).toBe(15);
  expect(state.doc.outputs[0].tracks[0].clips[0]).toMatchObject({ x: 220, y: 40 });
  const recorded = state.doc.outputs[0].tracks[0].clips[0].motionPath.points;
  const first = point(recorded[0].x, recorded[0].y);
  const moved = point(recorded[0].x + 20, recorded[0].y + 30);
  await page.mouse.move(first.x, first.y);
  await page.mouse.down();
  await page.mouse.move(moved.x, moved.y, { steps: 6 });
  await page.mouse.up();
  // Screen-to-canvas mapping is fractional, and browser pointer events report
  // whole client pixels: allow one screen pixel at the fitted zoom plus one
  // canvas unit.
  const pointerTolerance = 1 / scale + 1;
  await expect.poll(() => Math.abs(
    state.doc.outputs[0].tracks[0].clips[0].motionPath.points[0].x - (recorded[0].x + 20)
  )).toBeLessThanOrEqual(pointerTolerance);

  const latest = state.doc.outputs[0].tracks[0].clips[0].motionPath.points;
  const midpoint = point((latest[0].x + latest[1].x) / 2, (latest[0].y + latest[1].y) / 2);
  await page.mouse.click(midpoint.x, midpoint.y);
  await expect.poll(() => state.doc.outputs[0].tracks[0].clips[0].motionPath.points.length)
    .toBe(latest.length + 1);
  const inserted = state.doc.outputs[0].tracks[0].clips[0].motionPath.points;
  const deleted = point(inserted[1].x, inserted[1].y);
  await page.mouse.click(deleted.x, deleted.y, { button: 'right' });
  await expect.poll(() => state.doc.outputs[0].tracks[0].clips[0].motionPath.points.length)
    .toBe(inserted.length - 1);
  await page.getByRole('button', { name: 'Undo (Ctrl+Z)', exact: true }).click();
  await expect.poll(() => state.doc.outputs[0].tracks[0].clips[0].motionPath.points.length)
    .toBe(inserted.length);

  await page.getByRole('combobox', { name: 'Path easing', exact: true }).selectOption('easeInOut');
  await page.getByRole('switch', { name: 'Rotate with path', exact: true }).click();
  await expect.poll(() => state.doc.outputs[0].tracks[0].clips[0].motionPath?.followRotation).toBe(true);
  await page.getByRole('button', { name: 'Save (Ctrl+S)', exact: true }).click();
  await expect(page.getByRole('status', { name: 'Design save status' })).toContainText('Saved');
  await page.reload();
  await openDesigner(page);
  const persisted = state.doc.outputs[0].tracks[0].clips[0].motionPath;
  expect(persisted.ease).toBe('easeInOut');
  expect(persisted.followRotation).toBe(true);
  expect(persisted.points.length).toBeGreaterThanOrEqual(3);
});

test('inspector task tabs keep image AI drafts mounted and persist across reload', async ({ page }) => {
  await installMocks(page);
  await page.route('**/media/tools/status', (route) =>
    json(route, { operations: { inpaint: { available: true } }, tools: {} }));
  await openDesigner(page);

  await page.getByRole('tab', { name: 'Layers', exact: true }).click();
  await page.locator('[data-element-id="drop-target"]').click();
  await page.getByRole('tab', { name: 'Inspector', exact: true }).click();

  await expect(page.getByRole('tab', { name: 'Layout', exact: true })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Style', exact: true })).toBeVisible();
  await page.getByRole('tab', { name: 'AI Tools', exact: true }).click();
  await page.getByRole('button', { name: 'Inpaint', exact: true }).click();

  const prompt = page.getByPlaceholder('Inpaint prompt...');
  await expect(prompt).toBeVisible();
  await prompt.fill('remove the background crowd');

  // The tab switch hides the AI section but never unmounts it.
  await page.getByRole('tab', { name: 'Layout', exact: true }).click();
  await expect(prompt).toBeHidden();
  await expect(page.getByRole('group', { name: 'Focal point preview', exact: true })).toBeVisible();
  await page.getByRole('tab', { name: 'AI Tools', exact: true }).click();
  await expect(prompt).toHaveValue('remove the background crowd');

  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Design name' })).toHaveValue('Editing UX');
  await page.getByRole('tab', { name: 'Layers', exact: true }).click();
  await page.locator('[data-element-id="drop-target"]').click();
  await page.getByRole('tab', { name: 'Inspector', exact: true }).click();
  // The AI Tools tab was remembered for the image category; the draft itself
  // is session-local and intentionally starts empty after a reload.
  await expect(page.getByRole('tab', { name: 'AI Tools', exact: true })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('button', { name: 'Inpaint', exact: true }).click();
  await expect(page.getByPlaceholder('Inpaint prompt...')).toBeVisible();
});

test('text task tabs keep formatting and effects reachable and persist across reload', async ({ page }) => {
  await installMocks(page);
  await openDesigner(page);
  await selectBodyCopy(page);
  await expect(page.getByText('Text Styles', { exact: true })).toBeVisible();

  await editText(page);
  await expect(page.getByLabel('Text color', { exact: true })).toBeVisible();
  await page.getByRole('textbox', { name: 'Design name' }).click();

  await page.getByRole('tab', { name: 'Effects', exact: true }).click();
  await expect(page.getByText('Text Effects', { exact: true }).first()).toBeVisible();

  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Design name' })).toHaveValue('Editing UX');
  await editText(page);
  // Effects was the text category's remembered tab — no click needed.
  await expect(page.getByText('Text Effects', { exact: true }).first()).toBeVisible();
});

test('mobile inspector sheet shares the task tabs and remembers them', async ({ page }) => {
  await installMocks(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await openDesigner(page);
  await editText(page);
  const inspectorButton = page.getByRole('button', { name: 'Inspector', exact: true });
  if (await inspectorButton.isVisible()) await inspectorButton.click();

  await page.getByRole('tab', { name: 'Text', exact: true }).click();
  await expect(page.getByText('Text Styles', { exact: true })).toBeVisible();
  await expect(page.getByRole('radio', { name: 'UPPERCASE', exact: true })).toBeVisible();
  const formatting = page.getByRole('region', { name: 'Text formatting', exact: true });
  const widths = await formatting.evaluate((element) => ({ client: element.clientWidth, scroll: element.scrollWidth }));
  expect(widths.scroll).toBeLessThanOrEqual(widths.client + 1);
  await page.getByRole('button', { name: 'More spacing', exact: true }).click();
  await expect(page.getByRole('spinbutton', { name: 'Paragraph space', exact: true })).toBeVisible();

  await page.getByRole('tab', { name: 'Effects', exact: true }).click();
  const wave = page.getByRole('button', { name: 'Wave', exact: true });
  await wave.click();
  await expect(wave).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: 'Clear effects', exact: true })).toBeEnabled();
  await page.getByRole('tab', { name: 'Text', exact: true }).click();

  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Design name' })).toHaveValue('Editing UX');
  await editText(page);
  if (await inspectorButton.isVisible()) await inspectorButton.click();
  await expect(page.getByText('Text Styles', { exact: true })).toBeVisible();
});

test('page and format duplication reopen Pages and preserve exact linked content with Undo', async ({ page }) => {
  const doc = structuredClone(initialDoc) as any;
  Object.assign(doc.outputs[0], { formatId: 'ig-post', name: 'Instagram Post' });
  doc.outputs[0].children.forEach((child: any, index: number) => {
    child.originId = `source-origin-${index}`;
  });
  doc.outputs[0].pages = [{
    id: 'details-page', name: 'Details', background: { type: 'color', color: '#eef2ff' },
    children: [{
      ...structuredClone(doc.outputs[0].children[0]), id: 'details-copy', originId: 'details-origin',
      text: 'Details page',
    }],
  }];
  const state = await installMocks(page, doc);
  await page.addInitScript(() => {
    localStorage.setItem('designer-pages-bar-e2e-org', 'false');
  });
  await openDesigner(page);
  const pagesStrip = page.locator('div[aria-label="Pages"][aria-disabled]');
  await expect(pagesStrip).toHaveCount(0);

  await page.getByRole('button', { name: 'Format actions for Instagram Post', exact: true }).click();
  await page.getByRole('button', { name: 'Duplicate linked', exact: true }).click();
  await expect.poll(() => state.doc.outputs.length).toBe(2);
  await expect(pagesStrip).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('designer-pages-bar-e2e-org'))).toBeNull();
  expect(state.doc.outputs[1]).toMatchObject({ width: 400, height: 400, name: 'Instagram Post 2' });
  expect(state.doc.outputs[1].children.map((child: any) => child.originId))
    .toEqual(state.doc.outputs[0].children.map((child: any) => child.originId));
  expect(state.doc.outputs[1].pages[0].children[0]).toMatchObject({ text: 'Details page' });
  expect(state.doc.outputs[1].pages[0].children[0].originId).not.toBe('details-origin');
  expect(state.doc.outputs[1].pages[0].background).toEqual({ type: 'color', color: '#eef2ff' });

  await page.getByRole('button', { name: 'Pages', exact: true }).hover();
  await expect(page.getByText('Manage pages in this format', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Carousel', exact: true }).hover();
  await expect(page.getByText('Arrange slides; insert or delete at any position', { exact: true })).toBeVisible();

  await page.locator('[data-page-index="0"]').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Duplicate page', exact: true }).click();
  await expect.poll(() => state.doc.outputs[1].pages.length).toBe(2);
  expect(state.doc.outputs[0].pages).toHaveLength(1);
  expect(state.doc.outputs[1].pages[0].children[0].text).toBe('Hello world');
  expect(state.doc.outputs[1].pages[1].children[0].text).toBe('Details page');
  await page.getByRole('button', { name: 'Undo (Ctrl+Z)', exact: true }).click();
  await expect.poll(() => state.doc.outputs[1].pages.length).toBe(1);
  await page.getByRole('button', { name: 'Undo (Ctrl+Z)', exact: true }).click();
  await expect.poll(() => state.doc.outputs.length).toBe(1);

  await page.getByRole('button', { name: 'Freeze format', exact: true }).click();
  await expect(page.getByText('Frozen', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Add format', exact: true }).click();
  const addCustom = page.getByRole('button', { name: 'Add custom size', exact: true });
  await addCustom.scrollIntoViewIfNeeded();
  await expect(addCustom).toBeVisible();
  const customBox = await addCustom.boundingBox();
  expect(customBox).not.toBeNull();
  expect(customBox!.x).toBeGreaterThanOrEqual(0);
  expect(customBox!.x + customBox!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  expect(await addCustom.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
});

test('video format right-click duplicates exact timing independently with one Undo', async ({ page }) => {
  const state = await installMocks(page, initialVideoDoc);
  await openDesigner(page);

  await page.locator('[data-output-index="0"]').click({ button: 'right' });
  await page.getByRole('button', { name: 'Duplicate independently', exact: true }).click();

  await expect.poll(() => state.doc.outputs.length).toBe(2);
  const source = state.doc.outputs[0];
  const copy = state.doc.outputs[1];
  expect(copy).toMatchObject({ width: 400, height: 400, durationMs: 5000 });
  expect(copy.tracks).toHaveLength(source.tracks.length);
  expect(copy.tracks[0].clips[0]).toMatchObject({
    startMs: 0, endMs: 5000, x: 220, y: 40, width: 140, height: 100,
  });
  expect(copy.tracks[1].clips[0].crop).toEqual(source.tracks[1].clips[0].crop);
  expect(copy.tracks[1].clips[0].fileId).toBe('old-still-file');
  expect(copy.tracks[0].clips[0].id).not.toBe(source.tracks[0].clips[0].id);
  expect(copy.tracks[0].clips[0].originId).toBeUndefined();
  expect(copy.tracks[0].id).not.toBe(source.tracks[0].id);

  await page.getByRole('button', { name: 'Undo (Ctrl+Z)', exact: true }).click();
  await expect.poll(() => state.doc.outputs.length).toBe(1);
});

test('brand explanations and custom-size controls fit a narrow mobile layout', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installMocks(page);
  await page.route('**/brands', (route) => json(route, [{
    id: 'default-brand', name: 'Acme', enabled: true, isDefault: true,
    palette: [], fontFamilies: [], logoFileIds: [],
  }]));
  await openDesigner(page);

  await page.getByRole('button', { name: 'Tools', exact: true }).click();
  await page.getByRole('button', { name: 'Brand', exact: true }).click();
  const brandSelect = page.getByRole('combobox', { name: 'Brand Profile', exact: true });
  await expect(brandSelect).toBeVisible();
  expect(await brandSelect.locator('option').allTextContents()).toEqual([
    'General Mode — No brand rules',
    'Acme — Default',
  ]);
  await page.getByRole('region', { name: 'Brand', exact: true })
    .getByRole('button', { name: 'Collapse panel', exact: true }).click();

  await page.getByRole('button', { name: 'Add format', exact: true }).click();
  const addCustom = page.getByRole('button', { name: 'Add custom size', exact: true });
  await addCustom.scrollIntoViewIfNeeded();
  await expect(addCustom).toBeVisible();
  const box = await addCustom.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  expect(await addCustom.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
});


test('adding a page does not make Pages always visible on later single-page designs', async ({ page }) => {
  const doc = structuredClone(initialDoc) as any;
  doc.outputs[0].pages = [{
    id: 'second-page', children: [structuredClone(doc.outputs[0].children[0])],
  }];
  const state = await installMocks(page, doc);
  await openDesigner(page);
  const pagesStrip = page.locator('div[aria-label="Pages"][aria-disabled]');
  await expect(pagesStrip).toBeVisible();

  await page.getByRole('button', { name: 'Add page', exact: true }).click();
  await expect.poll(() => state.doc.outputs[0].pages.length).toBe(2);
  expect(await page.evaluate(() => localStorage.getItem('designer-pages-bar-e2e-org'))).toBeNull();

  state.doc = structuredClone(initialDoc);
  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Design name' })).toHaveValue('Editing UX');
  await expect(page.locator('.konva-stage').first()).toBeVisible();
  await expect(pagesStrip).toHaveCount(0);
});

test('adding a page preserves an explicit always-show Pages choice on later single-page designs', async ({ page }) => {
  const state = await installMocks(page);
  await openDesigner(page);
  const pagesStrip = page.locator('div[aria-label="Pages"][aria-disabled]');
  await expect(pagesStrip).toHaveCount(0);

  await page.getByRole('menuitem', { name: 'View', exact: true }).click();
  await page.getByRole('menuitemcheckbox', { name: 'Pages / Carousel', exact: true }).click();
  await expect(pagesStrip).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('designer-pages-bar-e2e-org'))).toBe('true');

  await page.getByRole('button', { name: 'Add page', exact: true }).click();
  await expect.poll(() => state.doc.outputs[0].pages?.length).toBe(1);
  expect(await page.evaluate(() => localStorage.getItem('designer-pages-bar-e2e-org'))).toBe('true');

  state.doc = structuredClone(initialDoc);
  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Design name' })).toHaveValue('Editing UX');
  await expect(page.locator('.konva-stage').first()).toBeVisible();
  await expect(pagesStrip).toBeVisible();
});

test('frozen and selected formats stay visually distinct without covering dimensions', async ({ page }) => {
  const doc = structuredClone(initialDoc) as any;
  doc.outputs[0].name = 'Selected';
  doc.outputs.push({
    ...structuredClone(doc.outputs[0]), id: 'frozen-output', name: 'Frozen copy',
  });
  await installMocks(page, doc);
  await openDesigner(page);

  await page.getByRole('button', { name: 'Freeze format', exact: true }).nth(1).click();
  const selected = page.locator('[data-output-index="0"] > button').first();
  const frozen = page.locator('[data-output-index="1"] > button').first();
  const selectedStyle = await selected.evaluate((element) => {
    const style = getComputedStyle(element);
    return { border: style.borderTopColor, background: style.backgroundColor };
  });
  const frozenStyle = await frozen.evaluate((element) => {
    const style = getComputedStyle(element);
    return { border: style.borderTopColor, background: style.backgroundColor };
  });
  expect(frozenStyle).not.toEqual(selectedStyle);

  const frozenLabel = frozen.getByText('Frozen', { exact: true });
  const dimensions = frozen.getByText('400×400', { exact: true });
  await expect(frozenLabel).toBeVisible();
  await expect(dimensions).toBeVisible();
  const labelBox = await frozenLabel.boundingBox();
  const dimensionsBox = await dimensions.boundingBox();
  expect(labelBox).not.toBeNull();
  expect(dimensionsBox).not.toBeNull();
  const overlaps = !(
    labelBox!.x + labelBox!.width <= dimensionsBox!.x ||
    dimensionsBox!.x + dimensionsBox!.width <= labelBox!.x ||
    labelBox!.y + labelBox!.height <= dimensionsBox!.y ||
    dimensionsBox!.y + dimensionsBox!.height <= labelBox!.y
  );
  expect(overlaps).toBe(false);
});

test('entrance, emphasis, and exit animations remain independent through save and reopen', async ({ page }) => {
  const state = await installMocks(page, initialVideoDoc);
  await openDesigner(page);
  const selectStillClip = async () => {
    await fitContextMenuCanvas(page);
    const point = await contextMenuCanvasPoint(page, 120, 260);
    await page.mouse.click(point.x, point.y);
    await expect(page.getByText('Animations', { exact: true })).toBeVisible();
  };
  const expectSelected = async () => {
    for (const name of ['Fade Up', 'Pulse', 'Fade Out']) {
      await expect(page.getByRole('button', { name, exact: true })).toHaveAttribute('aria-pressed', 'true');
    }
  };

  await selectStillClip();
  for (const name of ['Fade Up', 'Pulse', 'Fade Out']) {
    await page.getByRole('button', { name, exact: true }).click();
  }
  await expectSelected();
  await page.getByRole('button', { name: 'Fade Out', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Fade Out', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByRole('button', { name: 'Fade Up', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: 'Pulse', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Fade Out', exact: true }).click();
  await expectSelected();

  const savesBefore = state.saveDocs.length;
  await page.keyboard.press('Control+s');
  await expect.poll(() => state.saveDocs.length).toBeGreaterThan(savesBefore);
  const savedClip = (state.saveDocs.at(-1) as any).outputs[0].tracks[1].clips[0];
  expect(savedClip.id).toBe('still-clip');
  expect(savedClip.keyframes.map((frame: any) => frame.tMs)).toEqual([0, 0, 300, 500, 600, 4500, 5000]);

  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Design name' })).toHaveValue('Editing UX');
  await expect(page.locator('.konva-stage').first()).toBeVisible();
  await selectStillClip();
  await expectSelected();
  expect(state.doc.outputs[0].tracks[1].clips[0].keyframes).toEqual(savedClip.keyframes);
});

test('video canvas background color survives undo, reload, and Add Format', async ({ page }) => {
  const state = await installMocks(page, initialVideoDoc);
  await openDesigner(page);

  await expect(page.getByText('Background', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Blue', exact: true }).click();
  await expect(page.getByRole('button', { name: '#2B5CD3', exact: true })).toBeVisible();

  const stage = page.locator('.konva-stage').first();
  const box = await stage.boundingBox();
  if (!box) throw new Error('Canvas has no bounding box');
  const scale = Math.min(box.width / 400, box.height / 400) * 0.85;
  const sample = {
    x: (box.width - 400 * scale) / 2 + 200 * scale,
    y: (box.height - 400 * scale) / 2 + 100 * scale,
  };
  await expect.poll(() => stage.locator('canvas').first().evaluate((canvas: HTMLCanvasElement, point) => {
    const ratio = canvas.width / canvas.getBoundingClientRect().width;
    return Array.from(canvas.getContext('2d')!.getImageData(
      Math.round(point.x * ratio), Math.round(point.y * ratio), 1, 1,
    ).data);
  }, sample)).toEqual([43, 92, 211, 255]);

  await page.getByRole('button', { name: '#2B5CD3', exact: true }).click();
  const hex = page.getByRole('textbox', { name: 'Hex color' });
  await hex.fill('#B61A32');
  await hex.press('Enter');
  await expect(page.getByRole('button', { name: '#B61A32', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Undo (Ctrl+Z)', exact: true }).click();
  await expect(page.getByRole('button', { name: '#2B5CD3', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Redo (Ctrl+Shift+Z)', exact: true }).click();
  await expect(page.getByRole('button', { name: '#B61A32', exact: true })).toBeVisible();

  let saves = state.saveDocs.length;
  await page.keyboard.press('Control+s');
  await expect.poll(() => state.saveDocs.length).toBeGreaterThan(saves);
  expect((state.saveDocs.at(-1) as any).outputs[0].bg).toEqual({ type: 'color', color: '#B61A32' });
  expect((state.saveDocs.at(-1) as any).outputs[0]).not.toHaveProperty('background');

  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Design name' })).toHaveValue('Editing UX');
  await expect(page.getByRole('button', { name: '#B61A32', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Add format', exact: true }).click();
  await page.getByRole('checkbox', { name: /Instagram Reel \(Video\)/ }).check();
  await page.getByRole('button', { name: 'Add 1 format', exact: true }).click();
  saves = state.saveDocs.length;
  await page.keyboard.press('Control+s');
  await expect.poll(() => state.saveDocs.length).toBeGreaterThan(saves);
  expect((state.saveDocs.at(-1) as any).outputs[1].bg).toEqual({ type: 'color', color: '#B61A32' });
});

async function editingCanvasPoint(page: Page, x: number, y: number) {
  const stage = page.locator('.konva-stage').first();
  const box = await stage.boundingBox();
  if (!box) throw new Error('Canvas has no bounding box');
  const scale = Math.min(box.width / 400, box.height / 400) * 0.85;
  return {
    x: box.x + (box.width - 400 * scale) / 2 + x * scale,
    y: box.y + (box.height - 400 * scale) / 2 + y * scale,
  };
}

async function selectEditingLayer(page: Page, id: string) {
  await page.getByRole('tab', { name: 'Layers', exact: true }).click();
  await page.locator(`[data-element-id="${id}"]`).click();
  await page.getByRole('tab', { name: 'Inspector', exact: true }).click();
}

test('paint working files retain references but stay out of Files while exports remain visible', async ({ page }) => {
  const doc: any = structuredClone(initialDoc);
  doc.outputs[0].children.push({
    id: 'empty-paint', type: 'raster', name: 'Paint layer', x: 0, y: 0,
    width: 400, height: 400, rotation: 0, opacity: 1, locked: false, hidden: false,
  });
  const state = await installMocks(page, doc);
  await openDesigner(page);
  await selectEditingLayer(page, 'empty-paint');

  const canvas = page.getByRole('application', { name: 'Design canvas' });
  await canvas.press('b');
  const from = await editingCanvasPoint(page, 100, 100);
  const to = await editingCanvasPoint(page, 180, 140);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();

  await expect.poll(() => state.uploadRecords.some((file) => file.name === 'paint-empty-paint.png')).toBe(true);
  const paint = state.uploadRecords.find((file) => file.name === 'paint-empty-paint.png')!;
  expect(paint.internal).toBe('design-asset');
  await expect.poll(() => state.doc.outputs[0].children.find((child: any) => child.id === 'empty-paint')?.fileId)
    .toBe(paint.id);

  await page.getByRole('button', { name: 'Undo (Ctrl+Z)', exact: true }).click();
  await expect.poll(() => state.doc.outputs[0].children.find((child: any) => child.id === 'empty-paint')?.fileId)
    .toBeUndefined();
  await page.getByRole('button', { name: 'Redo (Ctrl+Shift+Z)', exact: true }).click();
  await expect.poll(() => state.doc.outputs[0].children.find((child: any) => child.id === 'empty-paint')?.fileId)
    .toBe(paint.id);

  await page.keyboard.press('Control+s');
  await expect.poll(() => state.saveDocs.length).toBeGreaterThan(0);
  await page.reload();
  await expect(page.locator('.konva-stage').first()).toBeVisible({ timeout: 60_000 });
  expect(state.doc.outputs[0].children.find((child: any) => child.id === 'empty-paint').fileId).toBe(paint.id);

  await page.getByRole('button', { name: 'Export', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Save to Files' }).click();
  await page.getByRole('button', { name: 'Next: Choose Folder' }).click();
  await page.getByRole('button', { name: 'Next: Export 1 file' }).click();
  await page.getByRole('button', { name: 'Export 1 file', exact: true }).click();
  await expect(page.getByRole('link', { name: /\.png$/ })).toBeVisible();
  expect(JSON.stringify(state.renderDocs.at(-1))).toContain(paint.id);
  const exported = state.libraryFiles.at(-1)!;
  expect(state.uploadRecords.find((file) => file.id === exported.id)?.internal).toBeNull();
  expect(state.libraryFiles.some((file) => file.id === paint.id)).toBe(false);

  await page.goto('/files');
  await expect(page.getByText(String(exported.originalName), { exact: true }).first()).toBeVisible();
  await expect(page.getByText(paint.name, { exact: true })).toHaveCount(0);
});

test('inpaint masks are internal while ordinary image replacements stay visible through reload', async ({ page }) => {
  const state = await installMocks(page);
  state.mediaOperations = { inpaint: { available: true } };
  await openDesigner(page);
  await selectEditingLayer(page, 'drop-target');

  await page.getByRole('tab', { name: 'AI Tools', exact: true }).click();
  await page.getByRole('button', { name: 'Inpaint', exact: true }).click();
  await page.getByPlaceholder('Inpaint prompt...').fill('Replace the selected area');
  await page.getByRole('button', { name: 'Draw mask…', exact: true }).click();
  await expect(page.locator('[data-workspace-panel="inspector"] canvas')).toBeVisible();
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(page.getByText('Mask ready', { exact: true })).toBeVisible();

  const mask = state.uploadRecords.find((file) => file.name.startsWith('mask-'))!;
  expect(mask.internal).toBe('design-asset');
  await page.getByRole('button', { name: 'Generate', exact: true }).click();
  await expect.poll(() => state.inpaintCalls.length).toBe(1);
  expect(state.inpaintCalls[0].maskUrl).toBe(mask.path);

  await dropPng(page, 120, 260, true);
  await expect.poll(() => state.uploadRecords.some((file) => file.name === 'replacement')).toBe(true);
  const replacement = state.uploadRecords.find((file) => file.name === 'replacement')!;
  await expect.poll(() => state.doc.outputs[0].children.find((child: any) => child.id === 'drop-target')?.fileId)
    .toBe(replacement.id);
  expect(replacement.internal).toBeNull();
  expect(state.libraryFiles.map((file) => file.id)).toEqual([replacement.id]);

  await page.keyboard.press('Control+s');
  await expect.poll(() => state.saveDocs.length).toBeGreaterThan(0);
  await page.reload();
  await expect(page.locator('.konva-stage').first()).toBeVisible({ timeout: 60_000 });
  expect(state.doc.outputs[0].children.find((child: any) => child.id === 'drop-target').fileId)
    .toBe(replacement.id);

  await page.goto('/files');
  await expect(page.getByText(replacement.name, { exact: true }).first()).toBeVisible();
  await expect(page.getByText(mask.name, { exact: true })).toHaveCount(0);
});

async function openDesignGallery(page: Page) {
  await page.getByRole('menuitem', { name: 'File', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Open Design…', exact: true }).click();
  return page.getByRole('dialog', { name: 'Open design', exact: true });
}

async function openTemplateGallery(page: Page) {
  await page.getByRole('menuitem', { name: 'File', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Browse Templates…', exact: true }).click();
  return page.getByRole('dialog', { name: 'Browse templates', exact: true });
}

async function openTemplateBulkCreate(page: Page) {
  const card = page.locator('[data-template-id="template-1"]');
  await card.getByRole('button', { name: 'More actions for Catalog Template', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Bulk Create from this template', exact: true }).click();
}

async function expectCompactTemplateCard(card: Locator, withBulkAction: boolean) {
  await card.hover();
  const thumbnail = card.locator(':scope > div').first();
  const preview = card.getByRole('button', { name: 'Preview Christmas party invitation', exact: true });
  const actions = preview.locator('..');
  await expect(actions).toHaveCSS('opacity', '1');
  const thumbnailBox = await thumbnail.boundingBox();
  const actionsBox = await actions.boundingBox();
  expect(thumbnailBox).not.toBeNull();
  expect(actionsBox).not.toBeNull();
  expect(actionsBox!.height / thumbnailBox!.height).toBeLessThanOrEqual(0.3);

  const controls = [
    card.getByRole('button', { name: 'Apply template Christmas party invitation', exact: true }),
    preview,
    ...(withBulkAction ? [card.getByRole('button', { name: 'More actions for Christmas party invitation', exact: true })] : []),
  ];
  for (const control of controls) {
    await expect(control).toBeVisible();
    const box = await control.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(thumbnailBox!.x);
    expect(box!.x + box!.width).toBeLessThanOrEqual(thumbnailBox!.x + thumbnailBox!.width + 1);
    expect(box!.y).toBeGreaterThanOrEqual(thumbnailBox!.y);
    expect(box!.y + box!.height).toBeLessThanOrEqual(thumbnailBox!.y + thumbnailBox!.height + 1);
  }

  const title = card.getByText('Christmas party invitation', { exact: true });
  await expect.poll(() => title.evaluate((element) => element.scrollHeight <= element.clientHeight + 1)).toBe(true);
  await expect(title).not.toHaveAttribute('data-tooltip-content', 'Christmas party invitation');
}

type DesignerStartSource = 'New Photo' | 'Template' | 'Recent Design';
type DesignerReturnControl = 'top bar' | 'Designer nav';

async function openDesignerStartSource(page: Page, source: DesignerStartSource) {
  await page.goto('/media/designer');
  const dialog = page.getByRole('dialog');
  await expect(page.getByText('Start a design', { exact: true })).toBeVisible();

  if (source === 'New Photo') {
    await dialog.getByRole('button', { name: /New Photo/ }).click();
    await dialog.getByRole('button', { name: /1080 × 1080/ }).first().click();
    await dialog.getByRole('button', { name: /^Create \(\d+\)$/ }).click();
    await expect(dialog).toHaveCount(0);
    return 'Untitled Design';
  }

  if (source === 'Template') {
    await dialog.getByRole('button', { name: 'Templates', exact: true }).click();
    await dialog.getByRole('button', { name: 'Apply template Christmas party invitation', exact: true }).click();
    await expect(page.getByRole('textbox', { name: 'Design name' })).toHaveValue('Christmas party invitation');
    await expect(dialog).toHaveCount(0);
    return 'Christmas party invitation';
  }

  await dialog.getByRole('button', { name: 'Open Gallery design 01', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Design name' })).toHaveValue('Gallery design 01');
  await expect(dialog).toHaveCount(0);
  return 'Gallery design 01';
}

async function returnToDesignerStart(page: Page, control: DesignerReturnControl, expectedRecentName: string) {
  if (control === 'top bar') {
    await page.getByRole('button', { name: 'Back to designs', exact: true }).click();
  } else {
    await page.getByRole('link', { name: 'Designer', exact: true }).first().click();
  }

  await expect(page.getByText('Start a design', { exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/media\/designer$/);
  await expect(page.getByText('Discard unsaved changes? Your current design will be replaced.')).toHaveCount(0);
  await expect(page.getByRole('dialog').getByText(expectedRecentName, { exact: true }).first()).toBeVisible();
}

for (const source of ['New Photo', 'Template', 'Recent Design'] as const) {
  for (const control of ['top bar', 'Designer nav'] as const) {
    test(`Designer start navigation returns from ${source} via ${control}`, async ({ page }) => {
      const state = await installMocks(page);
      let recentName = await openDesignerStartSource(page, source);
      if (source === 'New Photo') {
        recentName = `New Photo via ${control}`;
        await page.getByRole('textbox', { name: 'Design name' }).fill(recentName);
      }

      await returnToDesignerStart(page, control, recentName);
      expect(state.designCreates).toBe(source === 'Recent Design' ? 0 : 1);
    });
  }
}

test('Designer start navigation returns from Recent Design via mobile Back control', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installMocks(page);
  const recentName = await openDesignerStartSource(page, 'Recent Design');
  await expect(page.getByRole('button', { name: 'Back to designs', exact: true })).toBeVisible();
  await returnToDesignerStart(page, 'top bar', recentName);
});

test('Designer start navigation replaces the editor history entry', async ({ page }) => {
  await installMocks(page);
  await page.goto('/media');
  await page.getByRole('link', { name: 'Designer', exact: true }).first().click();
  await page.getByRole('dialog').getByRole('button', { name: 'Open Gallery design 01', exact: true }).click();
  await expect(page).toHaveURL(/designId=gallery-design-1/);

  await returnToDesignerStart(page, 'top bar', 'Gallery design 01');
  await page.goBack();
  await expect(page).toHaveURL(/\/media$/);
  await expect(page.getByText('Start a design', { exact: true })).toHaveCount(0);
});

test('Designer start navigation keeps failed unsaved work until discard is approved', async ({ page }) => {
  const state = await installMocks(page);
  await openDesigner(page);
  const nameInput = page.getByRole('textbox', { name: 'Design name' });
  await nameInput.fill('Unsaved return attempt');
  state.designSaveFailures = 10;

  await page.getByRole('button', { name: 'Back to designs', exact: true }).click();
  let decision = page.getByRole('dialog').filter({ hasText: 'Discard unsaved changes? Your current design will be replaced.' });
  await expect(decision).toBeVisible();
  await decision.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(decision).toHaveCount(0);
  await expect(nameInput).toHaveValue('Unsaved return attempt');
  await expect(page).toHaveURL(new RegExp(`designId=${DESIGN_ID}`));
  await expect(page.getByText('Start a design', { exact: true })).toHaveCount(0);

  await page.getByRole('button', { name: 'Back to designs', exact: true }).click();
  decision = page.getByRole('dialog').filter({ hasText: 'Discard unsaved changes? Your current design will be replaced.' });
  await expect(decision).toBeVisible();
  await decision.getByRole('button', { name: 'Discard changes', exact: true }).click();
  await expect(page.getByText('Start a design', { exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/media\/designer$/);
  expect(state.saveDocs).toHaveLength(0);
  await expect(page.getByRole('dialog').getByText('Gallery design 01', { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('dialog').getByText('Unsaved return attempt', { exact: true })).toHaveCount(0);
});

const galleryColumnCount = (list: Locator) => list.evaluate((element) =>
  getComputedStyle(element).gridTemplateColumns.split(' ').filter(Boolean).length
);

test('Open Design searches and sorts the full library with persistent compact sizing', async ({ page }) => {
  await installMocks(page);
  await openDesigner(page);
  let dialog = await openDesignGallery(page);
  let list = dialog.getByRole('list');
  await expect(list.getByRole('listitem')).toHaveCount(24);
  const mediumColumns = await galleryColumnCount(list);
  expect(mediumColumns).toBe(5);

  await dialog.getByRole('button', { name: 'Size S', exact: true }).click();
  expect(await galleryColumnCount(list)).toBeGreaterThan(mediumColumns);
  await expect(dialog.getByRole('button', { name: 'Size S', exact: true })).toHaveAttribute('aria-pressed', 'true');

  await dialog.getByRole('textbox', { name: 'Search designs' }).fill('R&D');
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect(list).toContainText('R&D launch');
  await expect(list).toContainText('No preview available');
  await dialog.getByRole('textbox', { name: 'Search designs' }).fill('');
  await expect(list.getByRole('listitem')).toHaveCount(24);
  await dialog.getByRole('button', { name: 'Load more', exact: true }).click();
  await expect(list.getByRole('listitem')).toHaveCount(26);
  expect(await list.getByRole('listitem').evaluateAll((cards) => new Set(cards.map((card) => card.getAttribute('data-design-id'))).size)).toBe(26);

  await dialog.getByRole('combobox', { name: 'Sort by' }).selectOption('name');
  await expect(list.getByRole('listitem').first()).toContainText('Gallery design 01');
  await dialog.getByRole('textbox', { name: 'Search designs' }).fill('R&D');
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await dialog.getByRole('button', { name: 'Open R&D launch', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  dialog = await openDesignGallery(page);
  list = dialog.getByRole('list');
  await expect(dialog.getByRole('button', { name: 'Size S', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await dialog.getByRole('button', { name: 'Size L', exact: true }).click();
  expect(await galleryColumnCount(list)).toBeLessThan(mediumColumns);
  await dialog.getByRole('combobox', { name: 'Sort by' }).selectOption('recent');
  await expect(list.getByRole('listitem').first()).toContainText('R&D launch');
  const open = list.getByRole('button', { name: 'Open R&D launch', exact: true });
  await open.focus();
  await expect.poll(() => open.evaluate((button) => getComputedStyle(button.parentElement!).opacity)).toBe('1');
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);
});

test('Browse Templates filters canonical categories and records Apply for recent ordering', async ({ page }) => {
  const state = await installMocks(page);
  await openDesigner(page);
  let dialog = await openTemplateGallery(page);
  let list = dialog.getByRole('list');
  await expect(list.getByRole('listitem')).toHaveCount(24);
  expect(await galleryColumnCount(list)).toBe(5);
  await expect(dialog.getByRole('button', { name: 'No folder', exact: true })).toBeVisible();

  const christmasCard = list.locator('[data-template-id="gallery-template-1"]');
  await expectCompactTemplateCard(christmasCard, true);
  await dialog.getByRole('button', { name: 'Size S', exact: true }).click();
  await expectCompactTemplateCard(christmasCard, true);
  await dialog.getByRole('button', { name: 'Size L', exact: true }).click();
  await expectCompactTemplateCard(christmasCard, true);
  await dialog.getByRole('button', { name: 'Size M', exact: true }).click();

  await dialog.locator('button[data-overflow-slot="inline"]').filter({ hasText: /^IG Post$/ }).click();
  await expect.poll(() => state.templateRequests.some((request) => request.includes('category=ig-post'))).toBe(true);
  await dialog.locator('button[data-overflow-slot="inline"]').filter({ hasText: /^All$/ }).click();
  await dialog.getByRole('textbox', { name: 'Search templates' }).fill('IG Post');
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect(list).toContainText('Unloaded launch');
  await expect(list).toContainText('IG Post');
  await expect(list).toContainText('No preview available');

  const card = list.getByRole('listitem').first();
  await card.hover();
  await dialog.getByRole('button', { name: 'Preview Unloaded launch', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Unloaded launch', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Unloaded launch', exact: true })).toHaveCount(0);
  await dialog.getByRole('combobox', { name: 'Sort by' }).selectOption('recent');
  await dialog.getByRole('button', { name: 'Apply template Unloaded launch', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(state.recentTemplateIds[0]).toBe('gallery-template-unloaded');

  dialog = await openTemplateGallery(page);
  list = dialog.getByRole('list');
  await dialog.getByRole('combobox', { name: 'Sort by' }).selectOption('recent');
  await expect(list.getByRole('listitem').first()).toContainText('Unloaded launch');
});

test('Start-screen Templates keep compact cards without a bulk card menu', async ({ page }) => {
  await installMocks(page);
  await page.goto('/media/designer');
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Templates', exact: true }).click();
  const list = dialog.getByRole('list');
  await expect(list.getByRole('listitem')).toHaveCount(24);
  const card = list.locator('[data-template-id="gallery-template-1"]');

  await expectCompactTemplateCard(card, false);
  await dialog.getByRole('button', { name: 'Size S', exact: true }).click();
  await expectCompactTemplateCard(card, false);
  await dialog.getByRole('button', { name: 'Size L', exact: true }).click();
  await expectCompactTemplateCard(card, false);
  await expect(card.getByRole('button', { name: 'More actions for Christmas party invitation', exact: true })).toHaveCount(0);
});

test.describe('touch devices', () => {
  test.use({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 1200, height: 900 },
  });

  test('Template card actions remain visible without hover on touch devices', async ({ page }) => {
    await installMocks(page);
    await page.goto('/media/designer');
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: 'Templates', exact: true }).tap();
    const preview = dialog.getByRole('button', { name: 'Preview Christmas party invitation', exact: true });
    await expect(preview).toBeVisible();
    expect(await page.evaluate(() => matchMedia('(hover: none)').matches)).toBe(true);
    await expect(preview.locator('..')).toHaveCSS('opacity', '1');
    await preview.tap();
    await expect(page.getByRole('dialog', { name: 'Christmas party invitation', exact: true })).toBeVisible();
  });
});

test('Bulk Create entry points preserve source context and batches survive navigation and reload', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const state = await installMocks(page, initialDoc, { catalog: 'bulk' });
  await openDesigner(page);

  await page.getByRole('button', { name: 'Export', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Bulk Create', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Bulk Create' })).toContainText('Source: Editing UX');
  await page.getByRole('button', { name: 'Close', exact: true }).last().click();

  await page.getByRole('menuitem', { name: 'File', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Bulk Create…', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Bulk Create' })).toContainText('Source: Editing UX');
  await page.getByRole('button', { name: 'Close', exact: true }).last().click();

  await page.goto('/media/designer');
  await page.getByRole('button', { name: /Bulk Create Turn a spreadsheet/ }).click();
  await page.getByRole('button', { name: 'Open Editing UX', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Bulk Create' })).toContainText('Source: Editing UX');
  await page.getByRole('button', { name: 'Close', exact: true }).last().click();

  await page.getByRole('button', { name: 'Browse templates', exact: true }).click();
  await openTemplateBulkCreate(page);
  const dialog = page.getByRole('dialog', { name: 'Bulk Create' });
  await expect(dialog).toContainText('Source: Catalog Template');
  await dialog.locator('input[type="file"]').setInputFiles({
    name: 'catalog.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('headline,hero\nAda,data:image/png;base64,one\nGrace,data:image/png;base64,two'),
  });
  await expect(dialog.getByRole('img', { name: /Product hero thumbnail/ })).toBeVisible();
  await expect(dialog).toContainText('Product hero');
  await expect(dialog).not.toContainText('template-image-internal');
  await dialog.getByRole('combobox', { name: /Hello world \(text\)/ }).selectOption('headline');
  await dialog.getByRole('combobox', { name: /Product hero \(image\)/ }).selectOption('hero');
  await dialog.getByRole('button', { name: 'Apply variable assignments' }).click();
  await dialog.getByRole('button', { name: 'Create 2 variations' }).click();
  await expect(dialog.getByRole('link', { name: 'Open batch' })).toHaveAttribute('href', '/media/designer?batchId=batch-1');
  expect(state.bulkRequests).toHaveLength(1);
  expect(state.bulkRequests[0]).toMatchObject({
    sourceTemplateId: 'template-1', sourceName: 'Catalog Template',
    doc: { mode: 'image' },
  });
  expect(state.designCreates).toBe(0);

  await dialog.getByRole('link', { name: 'Open editable design' }).first().click();
  await expect(page.getByRole('textbox', { name: 'Design name' })).toHaveValue('Variation 1');
  await expect(page.getByRole('link', { name: 'Back to batch' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Design name' })).toHaveValue('Variation 1');
  await page.getByRole('link', { name: 'Back to batch' }).click();

  await expect(page).toHaveURL(/batchId=batch-1/);
  await expect(page.getByText('Variation 1', { exact: true })).toBeVisible();
  await expect(page.getByText('Variation 2', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'All designs' }).click();
  await expect(page.getByText('Catalog Template', { exact: true })).toBeVisible();
  await expect(page.getByText('Variation 1', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Variation 2', { exact: true })).toHaveCount(0);

  await page.getByText('Catalog Template', { exact: true }).click();
  await page.getByRole('button', { name: 'Open Variation 2', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Design name' })).toHaveValue('Variation 2');
  await expect(page).toHaveURL(/designId=variation-2/);
  await page.reload();
  await expect(page.getByRole('link', { name: 'Back to batch' })).toBeVisible();
});


test('Bulk Create from an image template works over an unrelated video canvas', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await installMocks(page, initialVideoDoc, { catalog: 'bulk' });
  await openDesigner(page);

  await page.getByRole('button', { name: 'Browse templates', exact: true }).click();
  await openTemplateBulkCreate(page);

  await expect(page.getByRole('dialog', { name: 'Bulk Create' })).toContainText('Source: Catalog Template');
  await expect(page.getByText('Bulk Create is available for image designs.')).toHaveCount(0);
});


test('Start dialog Bulk Create keeps the selected template in the editor after close', async ({ page }) => {
  const state = await installMocks(page, initialDoc, { catalog: 'bulk' });
  await page.goto('/media/designer');

  await page.getByRole('button', { name: /Bulk Create Turn a spreadsheet/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Templates', exact: true }).click();
  await openTemplateBulkCreate(page);

  const dialog = page.getByRole('dialog', { name: 'Bulk Create' });
  await expect(dialog).toContainText('Source: Catalog Template');
  await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();

  await expect(page.getByRole('textbox', { name: 'Design name' })).toHaveValue('Catalog Template');
  await expect(page.getByText('Start a design', { exact: true })).toHaveCount(0);
  await expect(page.locator('.konva-stage').first()).toBeVisible();
  expect(state.designCreates).toBe(0);
});

test('text readability warning keeps fixes on one row and toggles the backdrop', async ({ page }) => {
  const lowContrastDoc = structuredClone(initialDoc) as any;
  lowContrastDoc.outputs[0].children[0].fill = '#ffffff';
  await installMocks(page, lowContrastDoc);
  await page.setViewportSize({ width: 1440, height: 900 });
  await openDesigner(page);
  await selectBodyCopy(page);

  const description = 'Adds a solid or see-through box behind the text, so it stays readable on busy photos.';
  const expectSingleRow = async (copy = {
    warning: 'Text is hard to read on this background',
    add: 'Add backdrop',
    darken: 'Darken background',
    color: 'Text color',
  }) => {
    const warning = page.getByRole('alert').filter({ hasText: copy.warning });
    await expect(warning).toContainText(copy.warning);
    await expect(warning).not.toContainText('Low contrast');
    await warning.scrollIntoViewIfNeeded();
    const row = page.getByTestId('designer-contrast-fixes');
    await expect(row.getByRole('button', { name: copy.add, exact: true })).toBeVisible();
    await expect(row.getByRole('button', { name: copy.darken, exact: true })).toHaveAttribute('title', copy.darken);
    await expect(row.getByRole('button', { name: copy.color, exact: true })).toBeVisible();
    const buttons = row.getByRole('button');
    const tops = await buttons.evaluateAll((elements) =>
      elements.map((button) => button.getBoundingClientRect().top)
    );
    expect(new Set(tops).size).toBe(1);
    expect(await row.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    expect(await buttons.evaluateAll((elements) => elements.every((button) => {
      const style = getComputedStyle(button);
      return style.overflow === 'hidden' && style.textOverflow === 'ellipsis';
    }))).toBe(true);
  };
  await expectSingleRow();

  const readability = page.getByRole('group', { name: 'Readability', exact: true });
  const info = readability.getByRole('button', { name: 'About Text backdrop', exact: true });
  await expect(info).toHaveAttribute('data-tooltip-content', description);
  await info.hover();
  await expect(page.locator('#tooltip')).toContainText(description);
  await expect(readability).toContainText(description);

  await page.getByTestId('designer-contrast-fixes').getByRole('button', { name: 'Text color', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Hex color', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByTestId('designer-contrast-fixes').getByRole('button', { name: 'Darken background', exact: true }).click();
  await expect(page.getByRole('button', { name: '#FFFFFF', exact: true })).toBeVisible();
  await expect(page.getByRole('alert').filter({ hasText: 'Text is hard to read on this background' })).toHaveCount(0);
  await page.getByRole('tab', { name: 'Layers', exact: true }).click();
  await expect(page.locator('[data-element-id^="background-dimmer-"]')).toBeVisible();
  await selectBodyCopy(page);

  const toggle = readability.getByRole('switch', { name: 'Text backdrop', exact: true });
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await toggle.click();
  await expect(readability.getByRole('switch', { name: 'Text backdrop', exact: true })).toHaveAttribute('aria-checked', 'true');
  await readability.getByRole('switch', { name: 'Text backdrop', exact: true }).click();
  await expect(readability.getByRole('switch', { name: 'Text backdrop', exact: true })).toHaveAttribute('aria-checked', 'false');
  await expect(page.getByRole('button', { name: 'Add Text Backdrop', exact: true })).toHaveCount(0);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.context().addCookies([{
    name: 'i18next',
    value: 'nl',
    url: `${process.env.E2E_BASE || 'http://localhost:4201'}/`,
  }]);
  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Naam ontwerp', exact: true })).toHaveValue('Editing UX');
  await expect(page.locator('.konva-stage').first()).toBeVisible();
  await page.getByRole('menuitem', { name: "Meer menu's", exact: true }).click();
  await page.getByRole('menuitem', { name: 'Lagen', exact: true }).click();
  const layers = page.getByRole('region', { name: 'Lagen', exact: true });
  await layers.locator('[data-element-id="body-copy"]').click();
  if (await layers.count()) {
    await layers.getByRole('button', { name: 'Paneel inklappen', exact: true }).click();
  }
  await page.getByRole('button', { name: 'Inspector', exact: true }).click();
  await expectSingleRow({
    warning: 'Tekst is moeilijk leesbaar op deze achtergrond',
    add: 'Achtergrond toevoegen',
    darken: 'Achtergrond verdonkeren',
    color: 'Tekstkleur',
  });
});


test('History names Inspector edits and tracks Current and Saved entries', async ({ page }) => {
  const state = await installMocks(page);
  await page.setViewportSize({ width: 1920, height: 1080 });
  await openDesigner(page);
  await expect(page.getByRole('button', { name: 'History', exact: true })).toContainText('History');
  await expect(page.getByRole('button', { name: 'Versions', exact: true })).toContainText('Versions');
  await expect(page.getByRole('button', { name: 'History', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Versions', exact: true })).toBeVisible();

  await selectBodyCopy(page);
  await page.getByRole('tab', { name: 'Layout', exact: true }).click();
  const x = page.getByRole('spinbutton', { name: 'X', exact: true });
  await x.fill('90');
  await x.press('Tab');

  await page.getByRole('button', { name: 'History', exact: true }).click();
  const history = page.getByRole('dialog', { name: 'History', exact: true });
  const moved = history.getByRole('option', { name: /Move layer/ });
  await expect(moved).toBeVisible();
  await expect(moved).toContainText('Current');
  await expect(history.getByText('Saved', { exact: true })).toBeVisible();
  await expect.poll(() => state.saveDocs.length).toBeGreaterThan(0);
  await expect(moved).toContainText('Saved');

  await history.getByRole('option', { name: /Open/ }).click();
  const opened = history.getByRole('option', { name: /Open/ });
  await expect(opened).toContainText('Current');
  await expect(moved).toContainText('Saved');

  await history.getByRole('button', { name: 'Close', exact: true }).click();
  await selectBodyCopy(page);
  await page.getByRole('button', { name: '#111111', exact: true }).click();
  const hex = page.getByRole('textbox', { name: 'Hex color', exact: true });
  await hex.fill('#ff0000');
  await hex.press('Enter');
  await page.getByRole('button', { name: 'History', exact: true }).click();
  const updatedHistory = page.getByRole('dialog', { name: 'History', exact: true });
  await expect(updatedHistory.getByRole('option', { name: /Change fill color/ })).toBeVisible();
  const darkBackground = await updatedHistory.evaluate((element) => getComputedStyle(element).backgroundColor);
  await page.evaluate(() => {
    document.querySelectorAll('.dark').forEach((element) => element.classList.remove('dark'));
    document.body.classList.add('light');
  });
  await expect.poll(() => updatedHistory.evaluate((element) => getComputedStyle(element).backgroundColor)).not.toBe(darkBackground);
});

test('VersionsPanel saves a first version, reports errors, and restores with one saved undo entry', async ({ page }) => {
  // History/Versions sit inside maxMedia:hidden (max-width: 1400px); use a
  // desktop width where the top-bar control is visible.
  await page.setViewportSize({ width: 1440, height: 1000 });
  const state = await installMocks(page, initialDoc, { catalog: 'bulk' });
  await page.goto('/media/designer');
  await page.getByRole('button', { name: /New Photo Image design/ }).click();
  await page.getByRole('button', { name: 'Custom size…', exact: true }).click();
  await page.getByPlaceholder('W', { exact: true }).fill('400');
  await page.getByPlaceholder('H', { exact: true }).fill('400');
  await page.getByRole('button', { name: 'Create design', exact: true }).click();
  await expect(page.locator('.konva-stage').first()).toBeVisible({ timeout: 60_000 });

  await page.getByRole('button', { name: 'Versions', exact: true }).click();
  const versionsPanel = page.getByRole('dialog', { name: 'Versions', exact: true });
  await expect(versionsPanel.getByText('No versions yet. Save a version to keep a named snapshot.')).toBeVisible();
  await versionsPanel.getByRole('button', { name: 'Save version', exact: true }).click();
  const saveDialog = page.getByRole('dialog', { name: 'Save version', exact: true });
  await saveDialog.getByRole('textbox', { name: 'Version name (optional)' }).fill('Milestone 1');

  state.failNextVersionCreate = true;
  await saveDialog.getByRole('button', { name: 'Save version', exact: true }).click();
  await expect(page.getByText('Failed to save version', { exact: true })).toBeVisible();
  await expect(saveDialog).toBeVisible();
  expect(state.versions).toHaveLength(0);

  await saveDialog.getByRole('button', { name: 'Save version', exact: true }).click();
  await expect(versionsPanel.getByText('Milestone 1', { exact: true })).toBeVisible();
  await expect(saveDialog).toHaveCount(0);
  expect(state.designCreates).toBe(1);
  expect(state.versionCreates).toEqual([{ name: 'Milestone 1' }]);

  await versionsPanel.getByRole('button', { name: 'Close', exact: true }).click();
  const stage = page.locator('.konva-stage').first();
  await stage.click({ button: 'right', position: { x: 60, y: 150 } });
  await page.getByRole('button', { name: 'Add Shape', exact: true }).click();
  await page.keyboard.press('Control+s');
  await expect.poll(() => state.saveDocs.length).toBeGreaterThan(0);
  expect(state.doc.outputs[0].children.filter((child: any) => child.type === 'shape')).toHaveLength(1);

  await page.getByRole('button', { name: 'Versions', exact: true }).click();
  const milestone = versionsPanel.getByRole('listitem').filter({ hasText: 'Milestone 1' });
  await milestone.getByRole('button', { name: 'Restore', exact: true }).click();
  const confirmation = page.getByRole('dialog', { name: 'Restore this version?', exact: true });
  await confirmation.getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(page.getByText('Version restored', { exact: true })).toBeVisible();
  await expect.poll(() => state.doc.outputs[0].children.filter((child: any) => child.type === 'shape').length).toBe(0);
  expect(state.restoreCalls).toEqual(['version-1']);
  expect(state.versions.some((version) => version.auto)).toBe(true);

  await page.getByRole('button', { name: 'History', exact: true }).click();
  const history = page.getByRole('dialog', { name: 'History', exact: true });
  const restored = history.getByRole('option', { name: /Restore version/ });
  await expect(restored).toBeVisible();
  await expect(restored).toContainText('Current');
  await expect(restored).toContainText('Saved');

  await page.getByRole('button', { name: /^Undo \(/ }).click();
  await expect(restored).toContainText('Saved');
  await expect(restored).not.toContainText('Current');
  await expect(page.getByRole('status', { name: 'Design save status' })).toHaveText('Unsaved changes');
  await page.getByRole('button', { name: /^Redo \(/ }).click();
  await expect(restored).toContainText('Current');
  await expect(restored).toContainText('Saved');
});

test('floating selection Delete remains clickable beside the docked workspace', async ({ page }) => {
  await installMocks(page);
  await openDesigner(page);
  await page.getByRole('tab', { name: 'Layers', exact: true }).click();
  await page.locator('[data-element-id="drop-target"]').click();
  const deleteAction = page.getByRole('button', { name: 'Delete', exact: true }).first();
  await expect(deleteAction).toBeVisible();
  const firstPanelTab = page.getByRole('tab').first();
  await expect(firstPanelTab).toBeVisible();

  await deleteAction.click({ trial: true });
  await firstPanelTab.click({ trial: true });

  await page.evaluate(() => { document.dir = 'rtl'; });
  await expect(deleteAction).toBeVisible();
  await deleteAction.click({ trial: true });
  await firstPanelTab.click({ trial: true });

  await deleteAction.click();

  await expect(page.locator('[data-element-id="drop-target"]')).toHaveCount(0);
  await expect(page.locator('[data-element-id="body-copy"]')).toBeVisible();
});

test('selection toolbar stays inside the available canvas beside the desktop panel', async ({ page }) => {
  await installMocks(page);
  await openDesigner(page);
  await selectBodyCopy(page);

  const toolbar = page.locator('[data-selection-toolbar]');
  const canvas = page.locator('[data-designer-canvas-area]');
  const panel = page.locator('[data-workspace-panel]');
  await expect(toolbar).toBeVisible();
  const toolbarBox = await toolbar.boundingBox();
  const canvasBox = await canvas.boundingBox();
  const panelBox = await panel.boundingBox();
  if (!toolbarBox || !canvasBox || !panelBox) throw new Error('Missing desktop toolbar layout bounds');
  expect(toolbarBox.x).toBeGreaterThanOrEqual(canvasBox.x);
  expect(toolbarBox.x + toolbarBox.width).toBeLessThanOrEqual(panelBox.x);
  expect(Math.abs((toolbarBox.x + toolbarBox.width / 2) - (canvasBox.x + canvasBox.width / 2))).toBeLessThanOrEqual(2);

  await page.getByRole('button', { name: 'Hide panel', exact: true }).click();
  await expect(panel).toBeHidden();
  const collapsedToolbar = await toolbar.boundingBox();
  const collapsedCanvas = await canvas.boundingBox();
  if (!collapsedToolbar || !collapsedCanvas) throw new Error('Missing collapsed toolbar layout bounds');
  expect(Math.abs((collapsedToolbar.x + collapsedToolbar.width / 2) - (collapsedCanvas.x + collapsedCanvas.width / 2))).toBeLessThanOrEqual(2);

  await page.getByRole('button', { name: 'Expand properties panel', exact: true }).click();
  await expect(panel).toBeVisible();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Delete', exact: true })).toHaveCount(0);
  await expect(page.locator('[data-element-id="body-copy"]')).toHaveCount(0);
});
