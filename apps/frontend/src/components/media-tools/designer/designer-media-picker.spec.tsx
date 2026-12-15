import React from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Designer } from './designer';
import { ModalManager } from '@postmill-ai/frontend/components/layout/new-modal';

const mocks = vi.hoisted(() => ({
  actionCtx: null as import('./actions').DesignerActionCtx | null,
  store: null as ReturnType<typeof import('./designer.store').createDesignerStore> | null,
  fetch: vi.fn(),
  toastShow: vi.fn(),
  pickers: [] as Array<Record<string, any>>,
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
  useDesignerActions: (store: unknown, ctx: import('./actions').DesignerActionCtx) => {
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
  useUser: () => ({ orgId: 'org-1', role: 'admin' }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mocks.toastShow }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-ai-active', () => ({
  useAiActive: () => false,
}));
vi.mock('@postmill-ai/frontend/components/layout/use-media-tools-status', () => ({
  useMediaToolsStatus: () => ({ status: undefined }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ isResolved: true, hasPermission: () => true }),
}));
vi.mock('./collaboration', () => ({
  useCollaboration: () => ({
    sendUpdate: vi.fn(),
    sendImageAwareness: vi.fn(),
    sendTimelineAwareness: vi.fn(),
  }),
}));
vi.mock('./use-pixel-ops', () => ({
  usePixelOps: () => ({
    baking: false,
    canEditPixels: false,
    hasLastFilter: false,
    hasSmartFilters: false,
  }),
}));
// Record the effective options for each open, exactly as `useMediaPicker`
// merges per-call overrides over the hook defaults.
vi.mock('../use-media-picker', () => ({
  useMediaPicker: (options: Record<string, any>) => ({
    open: () => mocks.pickers.push({ ...options }),
    openWith: (overrides: Record<string, any>) => mocks.pickers.push({ ...options, ...overrides }),
    element: null,
  }),
}));
vi.mock('./canvas', () => ({ DesignerCanvas: () => null }));
vi.mock('./video-timeline', () => ({ VideoTimeline: () => null }));
vi.mock('./selection-toolbar', () => ({ SelectionToolbar: () => null }));
vi.mock('./collaboration-cursors', () => ({ CollaborationCursors: () => null }));
vi.mock('./menu-bar', () => ({ MenuBar: () => null }));
vi.mock('./command-palette', () => ({ CommandPalette: () => null }));
vi.mock('./tool-rail', () => ({ ToolRail: () => null }));
vi.mock('./tool-options-bar', () => ({
  ToolOptionsBar: () => null,
  defaultToolOptions: () => ({}),
}));
vi.mock('./output-tabs', () => ({ OutputTabs: () => null }));
vi.mock('./panels/pages-panel', () => ({ PagesPanel: () => null }));
vi.mock('./panels/inspector-panel', () => ({ InspectorPanel: () => null }));
vi.mock('./panels/canvas-inspector', () => ({ CanvasInspector: () => null }));
vi.mock('./mobile-designer-tools', () => ({
  MobileQuickActions: () => null,
  MobileSheetHeader: () => null,
  MobileToolsDialog: () => null,
  MobileWorkspaceSheet: () => null,
}));
vi.mock('@postmill-ai/frontend/components/media-tools/fullscreen-button', () => ({
  FullscreenButton: () => null,
}));
vi.mock('@postmill-ai/frontend/components/ui/kebab-menu', () => ({
  KebabMenu: () => null,
}));
vi.mock('./sell-design/sell-design-dialog', () => ({
  SellDesignDialog: () => null,
}));

const renderDesigner = () =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <ModalManager>
        <Designer width={1080} height={1080} />
      </ModalManager>
    </SWRConfig>
  );

describe('Designer media picker', () => {
  beforeEach(() => {
    mocks.fetch.mockImplementation(async (url: string) => {
      const body = url.startsWith('/media/design-templates?')
        ? { templates: [], total: 0, page: 1, limit: 24 }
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
    cleanup();
    vi.clearAllMocks();
    mocks.actionCtx = null;
    mocks.store = null;
    mocks.pickers = [];
  });

  it('restricts Add Image without leaking the restriction into Insert ▸ Video', () => {
    renderDesigner();

    act(() => mocks.actionCtx?.onOpenMedia());
    act(() => mocks.actionCtx?.onInsertMedia('video'));

    expect(mocks.pickers[0]).toMatchObject({ kinds: ['image'], usageAction: 'none' });
    expect(mocks.pickers[1]).toMatchObject({ tabs: ['My Files', 'Stock Videos'] });
    expect(mocks.pickers[1].kinds).toBeUndefined();
  });
});
