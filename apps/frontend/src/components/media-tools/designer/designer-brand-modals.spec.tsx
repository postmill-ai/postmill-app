import type { DesignerOutput } from './designer.store';
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Designer } from './designer';
import { ModalManager, useModals } from '@postmill-ai/frontend/components/layout/new-modal';

const mocks = vi.hoisted(() => ({
  actionCtx: null as import('./actions').DesignerActionCtx | null,
  store: null as ReturnType<typeof import('./designer.store').createDesignerStore> | null,
  closeAll: null as (() => void) | null,
  kebabItems: [] as Array<{ label?: string; onClick?: () => void; divider?: boolean }>,
  fetch: vi.fn(),
  toastShow: vi.fn(),
  permissions: { isAdmin: true },
  collabOptions: null as null | {
    enabled: boolean;
    onConnectedChange?: (count: number) => void;
    onUnavailableChange?: (reason: 'refused' | 'too_large' | null) => void;
  },
  brands: {
    data: [
      {
        id: 'brand-a',
        name: 'A',
        enabled: true,
        isDefault: true,
        palette: ['#aaaaaa'],
        fontFamilies: ['A Font'],
        enforcement: { enabled: false },
      },
    ],
    mutate: vi.fn(),
  },
}));

vi.mock('./actions', () => ({
  useDesignerActions: (store: unknown, ctx: import('./actions').DesignerActionCtx): never[] => {
    mocks.store = store as NonNullable<typeof mocks.store>;
    mocks.actionCtx = ctx;
    return [];
  },
}));
vi.mock('@postmill-ai/frontend/components/settings/brand/use-brands', () => ({
  useBrands: () => mocks.brands,
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ orgId: 'org-1', role: 'membership-role-id' }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mocks.toastShow }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, params?: Record<string, unknown>) =>
    Object.entries(params || {})
      .filter(([key]) => key !== 'interpolation')
      .reduce((text, [key, value]) => text.replaceAll(`{{${key}}}`, String(value)), fallback),
  useTranslationSettings: () => ({ resolvedLanguage: 'en' }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-ai-active', () => ({
  useAiActive: () => false,
}));
vi.mock('@postmill-ai/frontend/components/layout/use-media-tools-status', () => ({
  useMediaToolsStatus: () => ({ status: undefined as undefined }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ isResolved: true, isAdmin: mocks.permissions.isAdmin, hasPermission: () => true }),
}));
vi.mock('./collaboration', () => ({
  useCollaboration: (options: NonNullable<typeof mocks.collabOptions>) => {
    mocks.collabOptions = options;
    return {
      sendUpdate: vi.fn(),
      sendImageAwareness: vi.fn(),
      sendTimelineAwareness: vi.fn(),
    };
  },
}));
vi.mock('./use-pixel-ops', () => ({
  usePixelOps: () => ({
    baking: false,
    canEditPixels: false,
    hasLastFilter: false,
    hasSmartFilters: false,
  }),
}));
vi.mock('../use-media-picker', () => ({
  useMediaPicker: () => ({ open: vi.fn(), openWith: vi.fn(), element: null as null }),
}));
vi.mock('./canvas', () => ({ DesignerCanvas: (): null => null }));
// Autosave previews are a separate pipeline (covered by autosave specs); keep
// this spec's debounce timing deterministic instead of rendering a canvas.
vi.mock('./output-thumbnail', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./output-thumbnail')>()),
  renderDesignLibraryPreview: vi.fn(async () => undefined),
}));
vi.mock('./video-timeline', () => ({ VideoTimeline: (): null => null }));
vi.mock('./selection-toolbar', () => ({ SelectionToolbar: (): null => null }));
vi.mock('./collaboration-cursors', () => ({ CollaborationCursors: (): null => null }));
vi.mock('./menu-bar', () => ({ MenuBar: (): null => null }));
vi.mock('./command-palette', () => ({ CommandPalette: (): null => null }));
vi.mock('./tool-rail', () => ({ ToolRail: (): null => null }));
vi.mock('./tool-options-bar', () => ({
  ToolOptionsBar: (): null => null,
  defaultToolOptions: () => ({}),
}));
vi.mock('./output-tabs', () => ({ OutputTabs: (): null => null }));
vi.mock('./panels/pages-panel', () => ({ PagesPanel: (): null => null }));
vi.mock('./panels/inspector-panel', () => ({ InspectorPanel: (): null => null }));
vi.mock('./panels/canvas-inspector', () => ({ CanvasInspector: (): null => null }));
vi.mock('./mobile-designer-tools', () => ({
  MobileQuickActions: (): null => null,
  MobileSheetHeader: (): null => null,
  MobileToolsDialog: (): null => null,
  MobileWorkspaceSheet: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/media-tools/fullscreen-button', () => ({
  FullscreenButton: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/ui/kebab-menu', () => ({
  KebabMenu: ({ items, ariaLabel }: {
    items: Array<{ label?: string; onClick?: () => void; divider?: boolean }>;
    ariaLabel: string;
  }): null => {
    if (ariaLabel === 'Export') mocks.kebabItems = items;
    return null;
  },
}));
vi.mock('./sell-design/sell-design-dialog', () => ({
  SellDesignDialog: (props: {
    onClose: () => void;
    onDirtyChange: (dirty: boolean) => void;
  }) => {
    return (
      <div>
        <h2>Sell Design Dialog</h2>
        <button onClick={props.onClose}>Close</button>
        <button onClick={props.onClose}>Cancel</button>
        <button onClick={() => props.onDirtyChange(true)}>Edit listing</button>
        <button onClick={() => props.onDirtyChange(false)}>Show progress</button>
      </div>
    );
  },
}));

const ModalControls = (): null => {
  const { closeAll } = useModals();
  React.useEffect(() => {
    mocks.closeAll = closeAll;
    return () => {
      mocks.closeAll = null;
    };
  }, [closeAll]);
  return null;
};

const renderDesigner = (showStart = false) =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <ModalManager>
        <ModalControls />
        <Designer {...(showStart ? {} : { width: 1080, height: 1080 })} />
      </ModalManager>
    </SWRConfig>
  );

describe('Designer app-root behavior', () => {
  beforeEach(() => {
    mocks.permissions.isAdmin = true;
    mocks.brands.data[0].enforcement.enabled = false;
    mocks.fetch.mockImplementation(async (url: string) => {
      const body: unknown = url.startsWith('/media/design-templates?')
        ? { templates: [] as never[], total: 0, page: 1, limit: 24 }
        : url.endsWith('/share')
          ? null
          : [];
      return {
        ok: true,
        status: 200,
        json: async () => body,
        text: async () => JSON.stringify(body),
      };
    });
  });

  afterEach(() => {
    act(() => mocks.closeAll?.());
    cleanup();
    vi.clearAllMocks();
    mocks.actionCtx = null;
    mocks.store = null;
    mocks.closeAll = null;
    mocks.collabOptions = null;
    mocks.kebabItems = [];
    localStorage.removeItem('designer-workspace-panel-org-1');
  });

  it('keeps a pending autosave across an unrelated re-render', async () => {
    vi.useFakeTimers();
    try {
      const view = renderDesigner();
      const store = mocks.store!;
      act(() => {
        store.getState().loadDesign(
          store.getState().doc,
          'design-autosave',
          'Pending save',
          null,
          null,
          { updatedAt: '2026-12-10T12:00:00.000Z' }
        );
        store.getState().addElement({
          id: '',
          type: 'text',
          x: 0,
          y: 0,
          width: 100,
          height: 30,
          rotation: 0,
          opacity: 1,
          locked: false,
          hidden: false,
          text: 'Pending edit',
        });
      });

      // A state-only re-render replaces the `useModals()` object. The autosave
      // instance and its debounce subscription must survive it.
      view.rerender(
        <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
          <ModalManager>
            <ModalControls />
            <Designer width={1080} height={1080} />
          </ModalManager>
        </SWRConfig>
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
        // The preview task is queued as a 0 ms timer once the debounce fires.
        await vi.advanceTimersByTimeAsync(10);
      });

      const puts = mocks.fetch.mock.calls.filter(
        ([url, init]) =>
          url === '/media/designs/design-autosave' &&
          (init as RequestInit | undefined)?.method === 'PUT'
      );
      expect(puts).toHaveLength(1);
      expect(store.getState().isDirty).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders ExportDialog through the real modal manager with brand context', async () => {
    renderDesigner();

    await act(async () => mocks.actionCtx?.onExport());

    expect(await screen.findByText('Export Design')).toBeTruthy();
  });

  it('updates an open Share dialog with live collaboration refusals and peer counts', async () => {
    renderDesigner();
    const store = mocks.store!;
    act(() => store.getState().loadDesign(store.getState().doc, 'design-share', 'Shared design'));

    fireEvent.click(await screen.findByRole('button', { name: 'Share' }));
    const dialog = await screen.findByRole('dialog', { name: 'Share design' });
    expect(within(dialog).getByText('Collaboration is off')).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Enable collaboration' }));
    expect(mocks.collabOptions?.enabled).toBe(true);

    act(() => mocks.collabOptions?.onConnectedChange?.(3));
    expect(within(dialog).getByText('3 connected')).toBeTruthy();

    act(() => mocks.collabOptions?.onUnavailableChange?.('too_large'));
    expect(within(dialog).getByRole('status').textContent).toBe('Too large for live collaboration');

    fireEvent.click(within(dialog).getByRole('button', { name: 'Stop Sharing' }));
    expect(mocks.collabOptions?.enabled).toBe(false);
    act(() => mocks.collabOptions?.onConnectedChange?.(0));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Enable collaboration' }));
    expect(mocks.collabOptions?.enabled).toBe(true);
    expect(within(dialog).queryByRole('status')).toBeNull();
    expect(within(dialog).getByText('0 connected')).toBeTruthy();
  });

  it('renders TemplatesPanel through the real modal manager with the selected brand', async () => {
    renderDesigner();

    await act(async () => mocks.actionCtx?.onBrowseTemplates());

    expect(await screen.findByText('No templates yet')).toBeTruthy();
    expect(mocks.fetch).toHaveBeenCalledWith(
      '/media/design-templates?page=1&limit=24&sort=newest&brandId=brand-a'
    );
  });

  it('keeps a template in the editor when Start launches and then closes Bulk Create', async () => {
    renderDesigner(true);
    const templateDoc = structuredClone(mocks.store!.getState().doc);
    mocks.fetch.mockImplementation(async (url: string) => {
      const body: unknown = url === '/media/design-templates/template-1'
        ? { id: 'template-1', name: 'Catalog Template', doc: templateDoc, isSystem: true }
        : url.startsWith('/media/design-templates?')
          ? {
              templates: [{
                id: 'template-1', name: 'Catalog Template', doc: { mode: 'image' }, isSystem: true,
              }],
              total: 1,
              page: 1,
              limit: 24,
            }
          : url.startsWith('/media/designs/batches?')
            ? { batches: [] as never[], total: 0 }
            : url.startsWith('/media/designs?')
              ? { designs: [] as never[], total: 0 }
              : [];
      return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
    });

    fireEvent.click(screen.getByRole('button', { name: /Bulk Create Turn a spreadsheet/ }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Templates' }));
    fireEvent.click(await screen.findByRole('button', { name: /More actions for/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Bulk Create from this template' }));

    expect(await screen.findByRole('dialog', { name: 'Bulk Create' })).toBeTruthy();
    // Bulk Create's own footer Close; the modal chrome's X is also named Close (KAN-421).
    fireEvent.click(screen.getAllByRole('button', { name: 'Close' }).at(-1)!);

    expect(screen.getByRole('textbox', { name: 'Design name' }))
      .toHaveProperty('value', 'Catalog Template');
    expect(screen.queryByText('Start a design')).toBeNull();
    expect(mocks.store!.getState()).toMatchObject({
      designId: null,
      designName: 'Catalog Template',
      templateId: 'template-1',
      doc: { mode: 'image' },
    });
  });

  it('keeps a dirty design in the editor when Browse templates launches Bulk Create', async () => {
    renderDesigner();
    const store = mocks.store!;
    act(() => {
      store.getState().loadDesign(store.getState().doc, 'design-x', 'My design');
      store.getState().addElement({
        id: 'unsaved-text', originId: 'unsaved-text', type: 'text',
        x: 20, y: 20, width: 200, height: 40, rotation: 0, opacity: 1,
        locked: false, hidden: false, text: 'Unsaved edit',
      });
    });
    const originalDoc = store.getState().doc;
    const templateDoc = structuredClone(originalDoc);
    mocks.fetch.mockImplementation(async (url: string) => {
      const body: unknown = url === '/media/design-templates/template-1'
        ? { id: 'template-1', name: 'Catalog Template', doc: templateDoc, isSystem: true }
        : url.startsWith('/media/design-templates?')
          ? {
              templates: [{
                id: 'template-1', name: 'Catalog Template', doc: { mode: 'image' }, isSystem: true,
              }],
              total: 1,
              page: 1,
              limit: 24,
            }
          : [];
      return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
    });

    await act(async () => mocks.actionCtx?.onBrowseTemplates());
    fireEvent.click(await screen.findByRole('button', { name: /More actions for/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Bulk Create from this template' }));

    expect(await screen.findByRole('dialog', { name: 'Bulk Create' })).toBeTruthy();
    expect(store.getState()).toMatchObject({
      designId: 'design-x', designName: 'My design', isDirty: true,
    });
    expect(store.getState().doc).toBe(originalDoc);
    expect((store.getState().doc.outputs[0] as DesignerOutput).children)
      .toContainEqual(expect.objectContaining({ id: 'unsaved-text', text: 'Unsaved edit' }));

    // Bulk Create's own footer Close; the modal chrome's X is also named Close (KAN-421).
    fireEvent.click(screen.getAllByRole('button', { name: 'Close' }).at(-1)!);
    expect(store.getState().doc).toBe(originalDoc);
    expect(store.getState().isDirty).toBe(true);
  });

  it('blocks Bulk Create from a video canvas before opening the modal', () => {
    renderDesigner();
    act(() => mocks.store!.getState().setMode('video'));

    act(() => mocks.actionCtx?.onBulkCreate());

    expect(mocks.toastShow).toHaveBeenCalledWith(
      'Bulk Create is available for image designs.',
      'warning'
    );
    expect(screen.queryByRole('dialog', { name: 'Bulk Create' })).toBeNull();
  });

  it('creates and remembers a new template when the saved template is no longer available', async () => {
    renderDesigner();
    const store = mocks.store!;
    act(() => {
      store.getState().setMode('video');
      store.getState().setTemplateId('deleted-template');
    });
    mocks.fetch.mockImplementation(async (url: string, options?: RequestInit) => {
      if (url === '/media/design-templates/deleted-template' && options?.method === 'PUT') {
        return { ok: false, status: 404, json: async () => ({ message: 'Template not found' }) };
      }
      if (url === '/media/design-templates' && options?.method === 'POST') {
        expect(store.getState().templateId).toBeNull();
        return { ok: true, status: 201, json: async () => ({ id: 'replacement-template' }) };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
    });

    await act(async () => mocks.actionCtx?.onSaveAsTemplate());

    const templateCalls = mocks.fetch.mock.calls.filter(([url]) =>
      String(url).startsWith('/media/design-templates')
    );
    expect(templateCalls.map(([url, options]) => [url, options?.method])).toEqual([
      ['/media/design-templates/deleted-template', 'PUT'],
      ['/media/design-templates', 'POST'],
    ]);
    expect(store.getState().templateId).toBe('replacement-template');
    expect(mocks.toastShow).toHaveBeenCalledWith(
      'The original template is no longer available, so a new template was created.',
      'success'
    );
  });

  describe('brand override permissions', () => {
    beforeEach(() => {
      mocks.brands.data[0].enforcement.enabled = true;
      localStorage.setItem(
        'designer-workspace-panel-org-1',
        JSON.stringify({ activeTab: 'brand', collapsed: false })
      );
    });

    it.each(['owner', 'admin'])('shows the workspace override to an %s with admin permission', async () => {
      renderDesigner();

      const override = await screen.findByRole('checkbox', { name: 'Admin override — allow save/export' });
      fireEvent.click(override);
      expect(mocks.store!.getState().brandAdminOverride).toBe(true);
    });

    it('hides the workspace override from an editor without admin permission', async () => {
      mocks.permissions.isAdmin = false;
      renderDesigner();

      await screen.findByRole('region', { name: 'Brand' });
      await waitFor(() => expect(screen.getByText('Brand Enforcement')).toBeTruthy());
      expect(screen.queryByRole('checkbox', { name: 'Admin override — allow save/export' })).toBeNull();
    });
  });

  describe('.pdesign rate-limit messages', () => {
    const RATE_LIMITED = 'Too many requests. Please slow down and try again in a moment.';
    const throttledBody = { statusCode: 429, message: 'ThrottlerException: Too Many Requests' };
    const jsonResponse = (body: unknown, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
      text: async () => JSON.stringify(body),
    });

    const loadSavedDesign = () => {
      const store = mocks.store!;
      act(() => store.getState().loadDesign(store.getState().doc, 'design-1', 'My design'));
    };

    it('replaces the throttled export-start body with the rate-limit notice', async () => {
      renderDesigner();
      loadSavedDesign();
      mocks.fetch.mockImplementation(async () => jsonResponse(throttledBody, 429));

      await act(async () => {
        mocks.actionCtx?.onExportPostmill();
      });

      await waitFor(() => expect(mocks.toastShow).toHaveBeenCalledWith(RATE_LIMITED, 'warning'));
      expect(mocks.toastShow).not.toHaveBeenCalledWith(
        expect.stringContaining('ThrottlerException'),
        expect.anything()
      );
      expect(mocks.fetch).toHaveBeenCalledWith('/media/designs/design-1/export', { method: 'POST' });
    });

    it('keeps a throttled export poll resumable and localizes the terminal poll error', async () => {
      vi.useFakeTimers();
      try {
        renderDesigner();
        loadSavedDesign();
        let polls = 0;
        mocks.fetch.mockImplementation(async (url: string) => {
          if (url === '/media/designs/design-1/export') return jsonResponse({ id: 'job-1' });
          polls += 1;
          if (polls === 1) return jsonResponse(throttledBody, 429);
          return jsonResponse({ message: 'No export job found' }, 404);
        });

        let pending: Promise<unknown> | undefined;
        await act(async () => {
          pending = Promise.resolve(mocks.actionCtx?.onExportPostmill());
        });

        await act(async () => {
          await vi.advanceTimersByTimeAsync(2000);
        });
        expect(polls).toBe(1);
        expect(mocks.toastShow).not.toHaveBeenCalledWith(RATE_LIMITED, 'warning');
        expect(mocks.toastShow).not.toHaveBeenCalledWith(
          expect.stringContaining('ThrottlerException'),
          expect.anything()
        );

        await act(async () => {
          await vi.advanceTimersByTimeAsync(2000);
        });
        await pending;

        expect(polls).toBe(2);
        expect(mocks.toastShow).toHaveBeenCalledWith('No export job found', 'warning');
        expect(mocks.toastShow).not.toHaveBeenCalledWith(
          expect.stringContaining('ThrottlerException'),
          expect.anything()
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('replaces a throttled import body with the rate-limit notice', async () => {
      renderDesigner();
      mocks.fetch.mockImplementation(async () => jsonResponse(throttledBody, 429));
      const input = document.querySelector('input[accept*=".pdesign"]') as HTMLInputElement;

      fireEvent.change(input, {
        target: { files: [new File(['design'], 'design.pdesign', { type: 'application/zip' })] },
      });

      await waitFor(() => expect(mocks.toastShow).toHaveBeenCalledWith(RATE_LIMITED, 'warning'));
      expect(mocks.toastShow).not.toHaveBeenCalledWith(
        expect.stringContaining('ThrottlerException'),
        expect.anything()
      );
    });
  });

  describe('Sell Design close guard', () => {
    const openSellDesign = async () => {
      expect(mocks.kebabItems).toEqual(expect.arrayContaining([
        expect.objectContaining({ label: 'Sell Design', onClick: expect.any(Function) }),
      ]));
      const item = mocks.kebabItems.find((entry) => entry.label === 'Sell Design');
      await act(async () => item?.onClick?.());
      expect(await screen.findByText('Sell Design Dialog')).toBeTruthy();
    };

    const closeSellDesign = (route: 'Close' | 'Cancel' | 'Escape') => {
      if (route === 'Escape') {
        fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape', code: 'Escape' });
      } else {
        fireEvent.click(screen.getByRole('button', { name: route }));
      }
    };

    it.each(['Close', 'Cancel', 'Escape'] as const)(
      'confirms a dirty listing for %s and closes freely in progress',
      async (route) => {
        renderDesigner();
        await openSellDesign();
        fireEvent.click(screen.getByRole('button', { name: 'Edit listing' }));

        closeSellDesign(route);

        const confirmation = await screen.findByRole('dialog', { name: 'Are you sure?' });
        fireEvent.click(within(confirmation).getByRole('button', { name: 'No' }));
        await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Are you sure?' })).toBeNull());
        expect(screen.getByText('Sell Design Dialog')).toBeTruthy();

        fireEvent.click(screen.getByRole('button', { name: 'Show progress' }));
        closeSellDesign(route);

        await waitFor(() => expect(screen.queryByText('Sell Design Dialog')).toBeNull());
        expect(screen.queryByRole('dialog', { name: 'Are you sure?' })).toBeNull();
      }
    );
  });

  describe('move-to-folder messages', () => {
    const RATE_LIMITED = 'Too many requests. Please slow down and try again in a moment.';
    const jsonResponse = (body: unknown, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
      text: async () => JSON.stringify(body),
    });
    const folder = {
      id: 'folder-1', name: 'Campaigns', parentId: null as null, children: [] as never[],
      _count: { files: 2, designs: 1, children: 0 },
    };

    const moveToCampaigns = async (putResponse: () => Promise<unknown>) => {
      renderDesigner();
      const store = mocks.store!;
      act(() => store.getState().loadDesign(store.getState().doc, 'design-1', 'My design'));
      mocks.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url === '/files/folders') return jsonResponse([folder]);
        if (url === '/media/designs/design-1' && init?.method === 'PUT') return putResponse();
        return jsonResponse([]);
      });

      fireEvent.click(screen.getByRole('button', { name: 'Move to folder' }));
      fireEvent.click(await screen.findByRole('button', { name: /Campaigns 3/ }));
    };

    it('replaces the throttled move body with the rate-limit notice', async () => {
      await moveToCampaigns(async () => jsonResponse(
        { statusCode: 429, message: 'ThrottlerException: Too Many Requests' },
        429
      ));

      await waitFor(() => expect(mocks.toastShow).toHaveBeenCalledWith(RATE_LIMITED, 'warning'));
      expect(mocks.toastShow).not.toHaveBeenCalledWith(
        expect.stringContaining('ThrottlerException'),
        expect.anything()
      );
    });

    it('still surfaces a specific move failure reason', async () => {
      await moveToCampaigns(async () => jsonResponse({ message: 'Folder is full' }, 409));

      await waitFor(() => expect(mocks.toastShow).toHaveBeenCalledWith('Folder is full', 'warning'));
    });
  });
});
