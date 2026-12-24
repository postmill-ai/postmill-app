import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { createDesignerStore } from './designer.store';
import { ExportDialog, outputExportFileBases } from './export-dialog';
import { DesignerExportError } from './export-format';
import {
  NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS,
  NO_WORKSPACE_SAVED_MEDIA_KEY,
  beginNoWorkspaceBatch,
  consumeNoWorkspaceRedirectPending,
  endNoWorkspaceBatch,
  flushExpiredNoWorkspaceBatchNotices,
  isNoWorkspaceBatchActive,
  markNoWorkspaceRedirectPending,
  readNoWorkspaceSavedMedia,
} from '@postmill-ai/frontend/components/layout/no.workspace';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  render: vi.fn(),
  pdf: vi.fn(),
  upload: vi.fn(),
  toast: vi.fn(),
  picks: vi.fn(),
  permissions: { isAdmin: true },
  brandViolations: [] as Array<{ key: string; text: string }>,
  navigate: vi.fn(),
}));

vi.mock('@postmill-ai/frontend/components/layout/no.workspace', async (importOriginal) => ({
  ...await importOriginal<typeof import('@postmill-ai/frontend/components/layout/no.workspace')>(),
  navigateToNoWorkspace: mocks.navigate,
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mocks.toast }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => {
  const translate = (_key: string, fallback: string, params?: Record<string, unknown>) =>
    Object.entries(params || {}).reduce(
      (text, [key, value]) => text.replaceAll(`{{${key}}}`, String(value)),
      fallback,
    );
  return { useT: () => translate };
});
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ isResolved: true, isAdmin: mocks.permissions.isAdmin }),
}));
vi.mock('@postmill-ai/frontend/components/composer/store', () => {
  const state: any = {
    integrations: [],
    selectedIntegrations: [],
    setAllIntegrations: (integrations: any[]) => {
      state.integrations = integrations;
    },
    setSelectedIntegrations: (selected: any[]) => {
      state.selectedIntegrations = selected.map((item) => ({
        integration: item.selectedIntegrations,
        settings: item.settings,
      }));
    },
  };
  return {
    useLaunchStore: Object.assign(
      (selector: (value: typeof state) => unknown) => selector(state),
      { getState: () => state },
    ),
  };
});
vi.mock('@postmill-ai/frontend/components/composer/picks.socials.component', () => ({
  PicksSocialsComponent: (props: any): null => {
    mocks.picks(props);
    return null;
  },
}));
vi.mock('@postmill-ai/frontend/components/shared/provider-icon', () => ({
  default: (): null => null,
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('react-konva', () => ({
  Stage: (): null => null,
  Layer: (): null => null,
  Rect: (): null => null,
  Group: (): null => null,
}));
vi.mock('./export-format', async (importOriginal) => ({
  ...await importOriginal<typeof import('./export-format')>(),
  renderOutputWithFallback: mocks.render,
  renderPdfWithDiagnostics: mocks.pdf,
  uploadExportBlob: mocks.upload,
}));
vi.mock('./panels/use-brand-colors', () => ({ useBrandColors: (): never[] => [] }));
vi.mock('./panels/use-brand-fonts', () => ({ useBrandFonts: (): never[] => [] }));
vi.mock('./brand-compliance', () => ({ getBrandViolations: () => mocks.brandViolations }));
vi.mock('./design-preflight', () => ({
  analyzeDesignerPreflight: () => ({ findings: [] as never[], unassessed: { contrast: 0, text: 0, geometry: 0 } }),
}));
vi.mock('./export-preflight', () => ({ ExportPreflight: (): null => null }));
vi.mock('./preflight-navigation', () => ({ openDesignerPreflightFinding: vi.fn() }));
vi.mock('./designer', () => ({ getThumbnailDataUrl: vi.fn() }));
vi.mock('./elements', () => ({
  CanvasElements: (): null => null,
  gradientFillProps: vi.fn(),
  getImageNaturalSize: vi.fn(),
}));
vi.mock('./textures', () => ({ textureFillProps: vi.fn() }));
vi.mock('./export-background', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./export-background')>()),
  ExportBackgroundImage: (): null => null,
}));
vi.mock('@postmill-ai/nestjs-libraries/media/designer-doc/svg-export', () => ({
  layersNeedingRaster: (): never[] => [],
  outputToSvg: vi.fn(),
  svgBackgroundNeedsRaster: () => false,
}));

const exportError = (stage: 'preview' | 'render' | 'upload', kind: 'http' | 'network', status?: number) =>
  new DesignerExportError({
    stage,
    output: 1,
    page: 1,
    format: 'jpeg',
    scale: 1,
    kind,
    status: status ?? kind,
  });

const noWorkspaceError = () =>
  new DesignerExportError(
    {
      stage: 'upload',
      output: 2,
      page: 1,
      format: 'jpeg',
      scale: 1,
      kind: 'http',
      status: 403,
    },
    undefined,
    true,
    'Your account is not a member of an active workspace',
    'NO_WORKSPACE',
  );

const makeStoreWithOutputs = (count: number) => {
  const store = createDesignerStore();
  const first = store.getState().doc.outputs[0];
  store.setState((state) => ({
    doc: {
      ...state.doc,
      outputs: Array.from({ length: count }, (_, index) => ({
        ...first,
        id: `out-${index}`,
        name: String.fromCharCode(65 + index),
      })),
    },
  }));
  store.getState().setDesignName('Test');
  return store;
};

const makeStore = () => {
  const store = createDesignerStore();
  const first = store.getState().doc.outputs[0];
  store.setState((state) => ({
    doc: {
      ...state.doc,
      outputs: [
        { ...first, id: 'out-a', name: 'A' },
        { ...first, id: 'out-b', name: 'B' },
      ],
    },
  }));
  store.getState().setDesignName('Test');
  return store;
};

const makeSingleOutputStore = () => {
  const store = makeStore();
  store.setState((state) => ({
    doc: { ...state.doc, outputs: state.doc.outputs.slice(0, 1) },
  }));
  return store;
};

const fetchResponse = (body: unknown) => ({ ok: true, json: async () => body });

const makeVideoStore = () => {
  const store = createDesignerStore(400, 400);
  const output = {
    formatId: 'custom', width: 400, height: 400,
    fps: 30, durationMs: 2000, tracks: [] as never[],
  };
  store.setState({
    designName: 'Test',
    doc: {
      version: 14,
      mode: 'video',
      outputs: [
        { ...output, id: 'video-a', name: 'A' },
        { ...output, id: 'video-b', name: 'B' },
      ],
    } as any,
  });
  return store;
};

const startVideoRender = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Folder' }));
  fireEvent.click(screen.getByRole('button', { name: 'Next: Export 2 file' }));
  fireEvent.click(screen.getByRole('button', { name: 'Start Render' }));
};

beforeEach(() => {
  mocks.permissions.isAdmin = true;
  mocks.brandViolations = [];
  mocks.fetch.mockReset().mockImplementation(async () => ({ ok: true, json: async (): Promise<never[]> => [] }));
  mocks.render.mockReset().mockImplementation(async (_doc, output, format, quality, scale) => ({
    blob: new Blob([output.id]),
    usedFormat: format,
    usedQuality: quality,
    usedScale: scale,
  }));
  mocks.pdf.mockReset().mockResolvedValue(new Blob(['pdf']));
  mocks.upload.mockReset();
  mocks.toast.mockReset();
  mocks.picks.mockReset();
  mocks.navigate.mockReset();
  window.sessionStorage.clear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  Object.assign(URL, {
    createObjectURL: vi.fn((blob: Blob) => `blob:${blob.size}`),
    revokeObjectURL: vi.fn(),
  });
});

afterEach(() => {
  cleanup();
  // Pending redirects and expired batch flushers are module state; a failed
  // assertion must not leak one into the next test.
  flushExpiredNoWorkspaceBatchNotices();
  consumeNoWorkspaceRedirectPending();
  window.sessionStorage.clear();
  vi.restoreAllMocks();
});

describe('ExportDialog previews', () => {
  it('renders one preview per selected output without repeating on rerenders', async () => {
    const store = makeStore();
    const dialog = () => (
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={store} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>
    );
    const { rerender } = render(dialog());

    fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Folder' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next: Export 2 file' }));

    await screen.findByRole('img', { name: 'Output 2' });
    await waitFor(() => expect(mocks.render).toHaveBeenCalledTimes(2));

    rerender(dialog());
    await waitFor(() => expect(mocks.render).toHaveBeenCalledTimes(2));
  });
});

describe('ExportDialog brand override permissions', () => {
  beforeEach(() => {
    mocks.brandViolations = [{ key: 'off_brand', text: 'Off-brand element' }];
  });

  const renderBrandOverrideDialog = async () => {
    const store = makeSingleOutputStore();
    store.getState().setBrandEnforcement(true);
    await act(async () => {
      render(
        <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
          <ExportDialog store={store} initialAction="save" onClose={vi.fn()} />
        </SWRConfig>,
      );
    });
    return store;
  };

  it.each(['owner', 'admin'])('shows the override to an %s with admin permission', async () => {
    const store = await renderBrandOverrideDialog();

    const override = screen.getByRole('checkbox', { name: 'Admin override — allow export' });
    expect(screen.getByRole('button', { name: 'Next: Choose Folder' })).toHaveProperty('disabled', true);
    fireEvent.click(override);
    expect(store.getState().brandAdminOverride).toBe(true);
    expect(screen.getByRole('button', { name: 'Next: Choose Folder' })).toHaveProperty('disabled', false);
  });

  it('hides the override from an editor without admin permission', async () => {
    mocks.permissions.isAdmin = false;
    await renderBrandOverrideDialog();

    expect(screen.queryByRole('checkbox', { name: 'Admin override — allow export' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Next: Choose Folder' })).toHaveProperty('disabled', true);
  });
});

describe('ExportDialog Create Post channels', () => {
  it('uses immediate selection for more than four matching channels', async () => {
    const store = makeSingleOutputStore();
    store.setState((state) => ({
      doc: {
        ...state.doc,
        outputs: state.doc.outputs.map((output) => ({
          ...output,
          formatId: 'x-post',
        })),
      },
    }));
    mocks.fetch.mockImplementation(async (url: string) => ({
      ok: true,
      json: async (): Promise<unknown> =>
        url === '/integrations/list'
          ? {
              integrations: Array.from({ length: 5 }, (_, index) => ({
                id: `channel-${index}`,
                identifier: 'x',
                name: `Channel ${index}`,
                disabled: false,
                inBetweenSteps: false,
              })),
            }
          : [],
    }));
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog
          store={store}
          initialAction="create-post"
          onClose={vi.fn()}
        />
      </SWRConfig>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Folder' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Channels' }));

    await waitFor(() => expect(mocks.picks).toHaveBeenCalled());
    expect(mocks.picks).toHaveBeenLastCalledWith({
      allowedIdentifiers: ['x'],
      transactional: false,
    });
  });
});

describe('ExportDialog static export recovery', () => {
  it('preserves a completed output and retries only the failed upload through the UI', async () => {
    mocks.upload
      .mockResolvedValueOnce({ id: 'file-a', path: '/files/a.png' })
      .mockRejectedValueOnce(exportError('upload', 'http', 500));
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={makeStore()} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Folder' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next: Export 2 file' }));
    await waitFor(() => expect(mocks.render).toHaveBeenCalledTimes(2));
    mocks.render.mockClear();

    fireEvent.click(screen.getByRole('button', { name: 'Export 2 file' }));
    expect(await screen.findByText('Some exports need attention')).toBeTruthy();
    expect(await screen.findByRole('link', { name: 'Test - A.jpg' })).toBeTruthy();
    expect(screen.getByText('Completed exports')).toBeTruthy();
    expect(mocks.render).toHaveBeenCalledTimes(2);
    expect(mocks.upload).toHaveBeenCalledTimes(2);

    mocks.upload.mockResolvedValueOnce({ id: 'file-b', path: '/files/b.jpg' });
    fireEvent.click(screen.getByRole('button', { name: 'Retry output' }));

    expect(await screen.findByText('Saved to /files')).toBeTruthy();
    expect(await screen.findByRole('link', { name: 'Test - B.jpg' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Test - A.jpg' })).toBeTruthy();
    expect(mocks.render).toHaveBeenCalledTimes(2);
    expect(mocks.upload).toHaveBeenCalledTimes(3);
  });

  it.each([429, 500])('offers manual recovery after a render HTTP %i failure', async (status) => {
    mocks.upload.mockResolvedValue({ id: 'file-a', path: '/files/a.jpg' });
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={makeSingleOutputStore()} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Folder' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next: Export 1 file' }));
    await waitFor(() => expect(mocks.render).toHaveBeenCalledTimes(1));
    mocks.render.mockClear()
      .mockRejectedValueOnce(exportError('render', 'http', status))
      .mockResolvedValueOnce({ blob: new Blob(['a']), usedFormat: 'jpeg', usedQuality: 0.92, usedScale: 1 });

    fireEvent.click(screen.getByRole('button', { name: 'Export 1 file' }));
    expect(await screen.findByText('Some exports need attention')).toBeTruthy();
    expect(screen.getByText(`A — Render failed with HTTP ${status}.`)).toBeTruthy();
    expect(mocks.render).toHaveBeenCalledTimes(1);
    expect(mocks.upload).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Retry output' }));
    expect(await screen.findByText('Saved to /files')).toBeTruthy();
    expect(mocks.render).toHaveBeenCalledTimes(2);
    expect(mocks.upload).toHaveBeenCalledTimes(1);
  });

  it('offers explicit Upload again recovery for an uncertain upload without duplicates', async () => {
    mocks.upload
      .mockResolvedValueOnce({ id: 'file-a', path: '/files/a.jpg' })
      .mockRejectedValueOnce(exportError('upload', 'network'));
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={makeStore()} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Folder' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next: Export 2 file' }));
    await waitFor(() => expect(mocks.render).toHaveBeenCalledTimes(2));
    mocks.render.mockClear();

    fireEvent.click(screen.getByRole('button', { name: 'Export 2 file' }));
    expect(await screen.findByText('Some exports need attention')).toBeTruthy();
    expect(screen.getByText(/The upload outcome is uncertain/)).toBeTruthy();
    expect(await screen.findByRole('link', { name: 'Test - A.jpg' })).toBeTruthy();
    expect(mocks.upload).toHaveBeenCalledTimes(2);

    mocks.upload.mockResolvedValueOnce({ id: 'file-b', path: '/files/b.jpg' });
    fireEvent.click(screen.getByRole('button', { name: 'Upload again' }));
    expect(await screen.findByText('Saved to /files')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Test - A.jpg' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Test - B.jpg' })).toBeTruthy();
    expect(mocks.render).toHaveBeenCalledTimes(2);
    expect(mocks.upload).toHaveBeenCalledTimes(3);
  });

  it('invalidates PNG 3x bytes and failures after Back and a JPEG 1x change', async () => {
    mocks.upload.mockRejectedValue(exportError('upload', 'http', 500));
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={makeStore()} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );

    for (const select of screen.getAllByRole('combobox')) {
      fireEvent.change(select, { target: { value: 'png' } });
    }
    fireEvent.click(screen.getByRole('button', { name: '3x' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Folder' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next: Export 2 file' }));
    await waitFor(() => expect(mocks.render).toHaveBeenCalledTimes(2));
    mocks.render.mockClear();

    fireEvent.click(screen.getByRole('button', { name: 'Export 2 file' }));
    expect(await screen.findByText('Some exports need attention')).toBeTruthy();
    expect(mocks.render.mock.calls.every((call) => call[2] === 'png' && call[4] === 3)).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    for (const select of screen.getAllByRole('combobox')) {
      fireEvent.change(select, { target: { value: 'jpeg' } });
    }
    fireEvent.click(screen.getByRole('button', { name: '1x' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Folder' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next: Export 2 file' }));
    await waitFor(() => expect(mocks.render).toHaveBeenCalledTimes(4));
    mocks.render.mockClear();
    mocks.upload.mockReset().mockImplementation((_endpoint, formData) => {
      const name = (formData.get('file') as File).name;
      return Promise.resolve({ id: `new-${name}`, path: `/files/${name}` });
    });

    expect(screen.queryByRole('button', { name: 'Retry failed' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Export 2 file' }));
    expect(await screen.findByText('Saved to /files')).toBeTruthy();
    const names = mocks.upload.mock.calls.map(([, formData]) => (formData.get('file') as File).name);
    expect(names).toEqual(['Test - A.jpg', 'Test - B.jpg']);
    expect(mocks.render).toHaveBeenCalledTimes(2);
    expect(mocks.render.mock.calls.every((call) => call[2] === 'jpeg' && call[4] === 1)).toBe(true);
  });

  it('clears a stale combined PDF failure when the format changes', async () => {
    mocks.pdf.mockRejectedValue(exportError('render', 'http', 500));
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={makeStore()} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );

    for (const select of screen.getAllByRole('combobox')) {
      fireEvent.change(select, { target: { value: 'pdf' } });
    }
    fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Folder' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next: Export 1 file' }));
    fireEvent.click(screen.getByRole('button', { name: 'Export 1 file' }));
    expect(await screen.findByText('Some exports need attention')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    for (const select of screen.getAllByRole('combobox')) {
      fireEvent.change(select, { target: { value: 'png' } });
    }
    fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Folder' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next: Export 2 file' }));
    await waitFor(() => expect(mocks.render).toHaveBeenCalledTimes(4));
    expect(screen.queryByRole('button', { name: 'Retry failed' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Export 2 file' })).toBeTruthy();
  });

  it('updates progress as each output finishes', async () => {
    let finishFirst!: (value: { id: string; path: string }) => void;
    let finishSecond!: (value: { id: string; path: string }) => void;
    mocks.upload
      .mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { finishSecond = resolve; }));
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={makeStore()} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Folder' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next: Export 2 file' }));
    await waitFor(() => expect(mocks.render).toHaveBeenCalledTimes(2));

    fireEvent.click(screen.getByRole('button', { name: 'Export 2 file' }));
    expect(await screen.findByRole('button', { name: 'Exporting 0/2…' })).toBeTruthy();
    await waitFor(() => expect(mocks.upload).toHaveBeenCalledTimes(1));
    finishFirst({ id: 'a', path: '/files/a.jpg' });
    expect(await screen.findByRole('button', { name: 'Exporting 1/2…' })).toBeTruthy();
    await waitFor(() => expect(mocks.upload).toHaveBeenCalledTimes(2));
    finishSecond({ id: 'b', path: '/files/b.jpg' });
    expect(await screen.findByText('Saved to /files')).toBeTruthy();
  });

  it('keeps completed downloads when the document changes on the done step', async () => {
    const store = makeStore();
    mocks.upload.mockImplementation((_endpoint, formData) => {
      const name = (formData.get('file') as File).name;
      return Promise.resolve({ id: `file-${name}`, path: `/files/${name}` });
    });
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={store} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Folder' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next: Export 2 file' }));
    await waitFor(() => expect(mocks.render).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole('button', { name: 'Export 2 file' }));
    expect(await screen.findByText('Saved to /files')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Test - A.jpg' })).toBeTruthy();
    const revocations = vi.mocked(URL.revokeObjectURL).mock.calls.length;

    act(() => {
      store.setState((state) => ({
        doc: {
          ...state.doc,
          outputs: state.doc.outputs.map((output) => ({ ...output, children: [] })),
        },
      }));
    });

    expect(screen.getByRole('link', { name: 'Test - A.jpg' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Test - B.jpg' })).toBeTruthy();
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(revocations);
  });

  it('localizes preview stage and retry advice', async () => {
    mocks.render.mockRejectedValue(exportError('preview', 'network'));
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={makeStore()} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Folder' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next: Export 2 file' }));

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(
      'Preview could not reach the server. Check your connection. You can still try the final export.',
      'warning',
    ));
    expect(mocks.render).toHaveBeenCalledTimes(2);
  });

  it('aborts the active render on unmount without starting an upload', async () => {
    const store = makeStore();
    const dialog = render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={store} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Folder' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next: Export 2 file' }));
    await waitFor(() => expect(mocks.render).toHaveBeenCalledTimes(2));
    let renderSignal: AbortSignal | undefined;
    mocks.render.mockClear().mockImplementation((_doc, _output, _format, _quality, _scale, _fetch, context) => {
      renderSignal = context.signal;
      return new Promise((_, reject) => {
        context.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      });
    });

    fireEvent.click(screen.getByRole('button', { name: 'Export 2 file' }));
    await waitFor(() => expect(renderSignal).toBeDefined());
    dialog.unmount();
    await waitFor(() => expect(renderSignal?.aborted).toBe(true));
    expect(mocks.upload).not.toHaveBeenCalled();
    expect(mocks.toast).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalledWith(
      '/notifications/designer-export-complete',
      expect.anything(),
    );
  });

  it('lets an active upload settle on unmount, reports the saved file, and cancels only the remaining queue', async () => {
    let finishUpload!: (value: { id: string; path: string }) => void;
    mocks.upload.mockImplementationOnce(() => new Promise((resolve) => { finishUpload = resolve; }));
    const dialog = render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={makeStore()} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Folder' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next: Export 2 file' }));
    await waitFor(() => expect(mocks.render).toHaveBeenCalledTimes(2));
    let renderSignal: AbortSignal | undefined;
    mocks.render.mockClear().mockImplementation(async (_doc, output, format, quality, scale, _fetch, context) => {
      renderSignal = context.signal;
      return { blob: new Blob([output.id]), usedFormat: format, usedQuality: quality, usedScale: scale };
    });

    fireEvent.click(screen.getByRole('button', { name: 'Export 2 file' }));
    await waitFor(() => expect(mocks.upload).toHaveBeenCalledTimes(1));
    dialog.unmount();
    const objectUrlsBeforeSettle = vi.mocked(URL.createObjectURL).mock.calls.length;
    expect(renderSignal?.aborted).toBe(false);
    finishUpload({ id: 'a', path: '/files/a.jpg' });
    await waitFor(() => expect(renderSignal?.aborted).toBe(true));
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(
      'Exported 1 file',
      'success',
      '/files',
      'Open in Files',
    ));
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledWith(
      '/notifications/designer-export-complete',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ count: 1 }),
      }),
    ));
    expect(mocks.upload).toHaveBeenCalledTimes(1);
    expect(mocks.render).toHaveBeenCalledTimes(1);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(objectUrlsBeforeSettle);
  });

  it('reports the outputs already in Files and stops when the workspace is lost mid-export', async () => {
    mocks.upload
      .mockResolvedValueOnce({ id: 'file-a', path: '/files/a.png' })
      .mockRejectedValueOnce(noWorkspaceError());
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={makeStoreWithOutputs(3)} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Folder' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next: Export 3 file' }));
    await waitFor(() => expect(mocks.render).toHaveBeenCalledTimes(3));
    mocks.render.mockClear();

    fireEvent.click(screen.getByRole('button', { name: 'Export 3 file' }));

    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledTimes(1));
    // The second output was refused with NO_WORKSPACE: the third is not even
    // rendered, and the output that did land is reported for /no-workspace.
    expect(mocks.upload).toHaveBeenCalledTimes(2);
    expect(mocks.render).toHaveBeenCalledTimes(2);
    expect(readNoWorkspaceSavedMedia()?.count).toBe(1);
    expect(
      JSON.parse(window.sessionStorage.getItem(NO_WORKSPACE_SAVED_MEDIA_KEY)!),
    ).toMatchObject({ count: 1 });
    // No in-dialog completion UI can survive the redirect.
    expect(screen.queryByText('Some exports need attention')).toBeNull();
    expect(screen.queryByText('Saved to /files')).toBeNull();
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('routes with every completed export when a poll noticed the lost workspace first', async () => {
    mocks.upload
      .mockResolvedValueOnce({ id: 'file-a', path: '/files/a.png' })
      .mockResolvedValueOnce({ id: 'file-b', path: '/files/b.png' });
    // The app-wide poll answered NO_WORKSPACE while the batch was saving: the
    // layout deferred its redirect, so this batch must route once it settles.
    markNoWorkspaceRedirectPending();
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={makeStore()} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Folder' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next: Export 2 file' }));
    await waitFor(() => expect(mocks.render).toHaveBeenCalledTimes(2));
    mocks.render.mockClear();

    fireEvent.click(screen.getByRole('button', { name: 'Export 2 file' }));

    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledTimes(1));
    // Both uploads finished, so both are reported — not just the one that
    // happened to be last.
    expect(mocks.upload).toHaveBeenCalledTimes(2);
    expect(readNoWorkspaceSavedMedia()?.count).toBe(2);
    expect(screen.queryByText('Saved to /files')).toBeNull();
  });

  it('reports uploaded exports when a slow upload outlives the export deferral cap', async () => {
    // One output lands, the next upload never settles. The batch never
    // returns, so only the layout's cap-triggered redirect can report the
    // file already in the library.
    mocks.upload
      .mockResolvedValueOnce({ id: 'file-a', path: '/files/a.png' })
      .mockImplementationOnce(() => new Promise(() => {}));
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={makeStoreWithOutputs(2)} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Folder' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next: Export 2 file' }));
    await waitFor(() => expect(mocks.render).toHaveBeenCalledTimes(2));
    mocks.render.mockClear();

    fireEvent.click(screen.getByRole('button', { name: 'Export 2 file' }));
    await waitFor(() => expect(mocks.upload).toHaveBeenCalledTimes(2));

    // Still inside the export bound: nothing is reported or redirected.
    expect(isNoWorkspaceBatchActive()).toBe(true);
    expect(readNoWorkspaceSavedMedia()).toBeNull();
    expect(mocks.navigate).not.toHaveBeenCalled();

    // The bound lapses while the second upload is still in flight and a
    // background request then loses the workspace. The layout flushes the
    // expired batch's notice before it unloads the tab.
    vi.spyOn(Date, 'now').mockReturnValue(
      Date.now() + NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS + 1,
    );
    expect(isNoWorkspaceBatchActive()).toBe(false);
    flushExpiredNoWorkspaceBatchNotices();

    expect(readNoWorkspaceSavedMedia()?.count).toBe(1);
    expect(
      JSON.parse(window.sessionStorage.getItem(NO_WORKSPACE_SAVED_MEDIA_KEY)!),
    ).toMatchObject({ count: 1 });
  });

  it('reports uploaded exports when a slow upload outlives the export deferral cap and another batch routes', async () => {
    // The same overrun as above, but the redirect is performed by an
    // overlapping media-save batch that settles last. That batch's consume path
    // must report the export's files before the tab leaves.
    mocks.upload
      .mockResolvedValueOnce({ id: 'file-a', path: '/files/a.png' })
      .mockImplementationOnce(() => new Promise(() => {}));
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={makeStoreWithOutputs(2)} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Folder' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next: Export 2 file' }));
    await waitFor(() => expect(mocks.render).toHaveBeenCalledTimes(2));
    mocks.render.mockClear();

    fireEvent.click(screen.getByRole('button', { name: 'Export 2 file' }));
    await waitFor(() => expect(mocks.upload).toHaveBeenCalledTimes(2));

    // An overlapping save batch is in flight and the workspace is lost.
    beginNoWorkspaceBatch();
    try {
      markNoWorkspaceRedirectPending();
      vi.spyOn(Date, 'now').mockReturnValue(
        Date.now() + NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS + 1,
      );
      expect(isNoWorkspaceBatchActive()).toBe(false);
    } finally {
      // The save batch settles last on disk; the export is still hung.
      endNoWorkspaceBatch();
    }

    expect(consumeNoWorkspaceRedirectPending()).toBe(true);
    expect(readNoWorkspaceSavedMedia()?.count).toBe(1);
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('reports uploaded exports when a slow render outlives the export deferral cap', async () => {
    // The first output uploads; the second render hangs past the bound before
    // it can settle, so the batch never records its count itself.
    mocks.upload.mockResolvedValue({ id: 'file-a', path: '/files/a.png' });
    mocks.render
      .mockResolvedValueOnce({
        blob: new Blob(['a']),
        usedFormat: 'png',
        usedQuality: 1,
        usedScale: 1,
      })
      .mockImplementationOnce(() => new Promise(() => {}));
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={makeStoreWithOutputs(2)} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Folder' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next: Export 2 file' }));
    await waitFor(() => expect(mocks.render).toHaveBeenCalledTimes(2));
    mocks.render.mockClear();
    // Re-apply the slow second render after the preview phase consumed the
    // one-shot implementations above.
    mocks.render
      .mockResolvedValueOnce({
        blob: new Blob(['a']),
        usedFormat: 'png',
        usedQuality: 1,
        usedScale: 1,
      })
      .mockImplementationOnce(() => new Promise(() => {}));

    fireEvent.click(screen.getByRole('button', { name: 'Export 2 file' }));
    await waitFor(() => expect(mocks.upload).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mocks.render).toHaveBeenCalledTimes(2));

    vi.spyOn(Date, 'now').mockReturnValue(
      Date.now() + NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS + 1,
    );
    expect(isNoWorkspaceBatchActive()).toBe(false);
    flushExpiredNoWorkspaceBatchNotices();

    expect(readNoWorkspaceSavedMedia()?.count).toBe(1);
  });
});


describe('ExportDialog video render retry guards', () => {
  it('reuses the same output idempotency key when Retry follows a lost enqueue response', async () => {
    const attemptKeys: Record<string, Array<string | undefined>> = {};
    let lostResponse = false;
    mocks.fetch.mockImplementation((url: string, options?: { body?: string }) => {
      if (url === '/media/designs/render-video') {
        const body = JSON.parse(options!.body!);
        const outputId = body.composition.id as string;
        attemptKeys[outputId] = [...(attemptKeys[outputId] || []), body.idempotencyKey];
        if (outputId === 'video-a' && !lostResponse) {
          lostResponse = true;
          return Promise.reject(new TypeError('Network response was lost'));
        }
        const attempt = attemptKeys[outputId].length;
        return Promise.resolve(fetchResponse({ id: `job-${outputId}-${attempt}` }));
      }
      if (url.startsWith('/media/designs/render-video/')) {
        return Promise.resolve(fetchResponse({ status: 'rendering', progress: 10 }));
      }
      return Promise.resolve(fetchResponse([]));
    });
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={makeVideoStore()} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );

    startVideoRender();
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));

    await waitFor(() => expect(attemptKeys['video-a']).toHaveLength(2));
    expect(attemptKeys['video-a'][0]).toEqual(expect.any(String));
    expect(attemptKeys['video-a'][1]).toBe(attemptKeys['video-a'][0]);
  });

  it('mints a fresh output idempotency key when retrying a genuinely failed job', async () => {
    const attemptKeys: string[] = [];
    mocks.fetch.mockImplementation((url: string, options?: { body?: string }) => {
      if (url === '/media/designs/render-video') {
        const body = JSON.parse(options!.body!);
        if (body.composition.id === 'video-a') attemptKeys.push(body.idempotencyKey);
        return Promise.resolve(fetchResponse({
          id: body.composition.id === 'video-a' ? `job-a-${attemptKeys.length}` : 'job-b',
        }));
      }
      if (url.startsWith('/media/designs/render-video/job-a-')) {
        return Promise.resolve(fetchResponse({ status: 'failed', errorMessage: 'Render failed' }));
      }
      if (url === '/media/designs/render-video/job-b') {
        return Promise.resolve(fetchResponse({ status: 'rendering', progress: 10 }));
      }
      return Promise.resolve(fetchResponse([]));
    });
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={makeVideoStore()} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );

    startVideoRender();
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));

    await waitFor(() => expect(attemptKeys).toHaveLength(2));
    expect(attemptKeys[0]).toEqual(expect.any(String));
    expect(attemptKeys[1]).toEqual(expect.any(String));
    expect(attemptKeys[1]).not.toBe(attemptKeys[0]);
  });

  it('enqueues each failed output once on a double-click Retry', async () => {
    const postIds = ['job-a', 'job-b'];
    let postCount = 0;
    let resolveRetry: ((value: any) => void) | undefined;
    mocks.fetch.mockImplementation((url: string, options?: { body?: string }) => {
      if (url === '/media/designs/render-video') {
        postCount += 1;
        const id = postIds[postCount - 1];
        return id
          ? Promise.resolve(fetchResponse({ id }))
          : new Promise((resolve) => { resolveRetry = resolve; });
      }
      if (url === '/media/designs/render-video/job-a') {
        return Promise.resolve(fetchResponse({ status: 'failed', errorMessage: 'Render failed' }));
      }
      if (url === '/media/designs/render-video/job-b') {
        return Promise.resolve(fetchResponse({ status: 'rendering', progress: 10 }));
      }
      return Promise.resolve(fetchResponse([]));
    });
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={makeVideoStore()} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );

    startVideoRender();

    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(postCount).toBe(2);
    expect((retry as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(retry);
    fireEvent.click(retry);

    expect(postCount).toBe(3);
    expect((retry as HTMLButtonElement).disabled).toBe(true);

    await act(async () => {
      resolveRetry?.(fetchResponse({ id: 'job-a2' }));
    });
  });

  it('blocks Back and Use completed renders while a sibling render is still running', async () => {
    const postIds = ['job-a', 'job-b', 'job-c'];
    let postCount = 0;
    mocks.fetch.mockImplementation((url: string, options?: { body?: string }) => {
      if (url === '/media/designs/render-video') {
        const id = postIds[postCount];
        postCount += 1;
        return Promise.resolve(fetchResponse({ id }));
      }
      if (url === '/media/designs/render-video/job-a') {
        return Promise.resolve(fetchResponse({
          status: 'completed',
          fileId: 'file-a',
          artifactUrl: '/files/a.mp4',
        }));
      }
      if (url === '/media/designs/render-video/job-b') {
        return Promise.resolve(fetchResponse({ status: 'failed', errorMessage: 'Render failed' }));
      }
      if (url === '/media/designs/render-video/job-c') {
        return Promise.resolve(fetchResponse({ status: 'rendering', progress: 25 }));
      }
      return Promise.resolve(fetchResponse([]));
    });
    const store = makeVideoStore();
    store.setState((state) => ({
      doc: {
        ...state.doc,
        outputs: [
          ...state.doc.outputs,
          { ...state.doc.outputs[0], id: 'video-c', name: 'C' },
        ],
      },
    }));
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={store} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Folder' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next: Export 3 file' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start Render' }));

    expect(await screen.findByText('Render Failed')).toBeTruthy();
    const back = screen.getByRole('button', { name: 'Back' }) as HTMLButtonElement;
    const useCompleted = screen.getByRole('button', { name: 'Use completed renders' }) as HTMLButtonElement;

    expect(back.disabled).toBe(true);
    expect(useCompleted.disabled).toBe(true);
    expect(screen.getByText(/can't be cancelled and are still charged/)).toBeTruthy();

    fireEvent.click(back);
    fireEvent.click(useCompleted);
    expect(screen.getByText('Render Failed')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });
});


describe('ExportDialog source design provenance', () => {
  it('sends a trimmed, bounded design name with static uploads', async () => {
    const store = makeSingleOutputStore();
    store.getState().setDesignName(`  ${'D'.repeat(201)}  `);
    mocks.upload.mockResolvedValue({ id: 'file-a', path: '/files/a.jpg' });
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={store} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Folder' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next: Export 1 file' }));
    await waitFor(() => expect(mocks.render).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Export 1 file' }));

    expect(await screen.findByText('Saved to /files')).toBeTruthy();
    const [, formData] = mocks.upload.mock.calls[0];
    expect(formData.get('sourceDesignName')).toBe('D'.repeat(200));
  });

  it('sends the design name when enqueueing video renders', async () => {
    const store = createDesignerStore(400, 400);
    store.setState({
      designName: 'Summer Launch',
      doc: {
        version: 14,
        mode: 'video',
        outputs: [{
          id: 'video-output', formatId: 'custom', name: 'Square', width: 400, height: 400,
          fps: 30, durationMs: 2000, tracks: [],
        }],
      } as any,
    });
    mocks.fetch.mockImplementation(async (url: string) => ({
      ok: true,
      json: async (): Promise<unknown> => url === '/media/designs/render-video' ? { id: 'job-1' } : [],
    }));
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={store} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Folder' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next: Export 1 file' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start Render' }));

    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledWith(
      '/media/designs/render-video',
      expect.objectContaining({ method: 'POST' }),
    ));
    const request = mocks.fetch.mock.calls.find(([url]) => url === '/media/designs/render-video');
    expect(JSON.parse(request![1].body)).toMatchObject({ sourceDesignName: 'Summer Launch' });
  });
});

describe('ExportDialog video render recovery', () => {
  it('keeps a rejected output failed instead of completing a partial batch', async () => {
    mocks.fetch.mockImplementation(async (url: string, options?: { body?: string }) => {
      if (url === '/media/designs/render-video') {
        const composition = JSON.parse(options!.body!).composition;
        return composition.id === 'video-a'
          ? { ok: true, json: async () => ({ id: 'job-a' }) }
          : { ok: false, json: async () => ({ message: 'Poster exceeds duration' }) };
      }
      if (url === '/media/designs/render-video/job-a') {
        return {
          ok: true,
          json: async (): Promise<unknown> => ({
            status: 'completed', progress: 100, fileId: 'file-a',
            artifactUrl: '/files/a.mp4', thumbnailUrl: '/files/a.jpg',
          }),
        };
      }
      return { ok: true, json: async (): Promise<never[]> => [] };
    });
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={makeVideoStore()} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );

    startVideoRender();

    expect(await screen.findByText('Render Failed')).toBeTruthy();
    expect(screen.getByText('Poster exceeds duration')).toBeTruthy();
    expect(screen.queryByText('Render Complete')).toBeNull();
  });

  it('preserves accepted jobs when a later enqueue throws and retries only the interrupted output', async () => {
    const renderedOutputIds: string[] = [];
    mocks.fetch.mockImplementation(async (url: string, options?: { body?: string }) => {
      if (url === '/media/designs/render-video') {
        const composition = JSON.parse(options!.body!).composition;
        renderedOutputIds.push(composition.id);
        if (composition.id === 'video-b' && renderedOutputIds.length === 2) {
          throw new Error('socket closed');
        }
        return { ok: true, json: async () => ({ id: composition.id === 'video-a' ? 'job-a' : 'job-b' }) };
      }
      if (url === '/media/designs/render-video/job-a') {
        return { ok: true, json: async () => ({ status: 'processing', progress: 40 }) };
      }
      return { ok: true, json: async (): Promise<never[]> => [] };
    });
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={makeVideoStore()} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );

    startVideoRender();

    expect(await screen.findByText('Render Failed')).toBeTruthy();
    expect(screen.getByText('socket closed')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() => expect(renderedOutputIds).toEqual(['video-a', 'video-b', 'video-b']));
    expect(mocks.fetch.mock.calls.filter(([url]) => url === '/media/designs/render-video/job-a').length).toBeGreaterThan(0);
  });

  it('keeps a still-running output tracked while retrying a failed sibling', async () => {
    let completeFirst = false;
    const renderedOutputIds: string[] = [];
    mocks.fetch.mockImplementation(async (url: string, options?: { body?: string }) => {
      if (url === '/media/designs/render-video') {
        const composition = JSON.parse(options!.body!).composition;
        renderedOutputIds.push(composition.id);
        return { ok: true, json: async () => ({ id: composition.id === 'video-a' ? 'job-a' : renderedOutputIds.length === 2 ? 'job-b' : 'job-b-retry' }) };
      }
      if (url === '/media/designs/render-video/job-a') {
        return {
          ok: true,
          json: async (): Promise<unknown> => completeFirst
            ? {
                status: 'completed', progress: 100, fileId: 'file-a',
                artifactUrl: '/files/a.mp4', thumbnailUrl: '/files/a.jpg',
              }
            : { status: 'processing', progress: 40 },
        };
      }
      if (url === '/media/designs/render-video/job-b' || url === '/media/designs/render-video/job-b-retry') {
        return { ok: true, json: async () => ({ status: 'failed', errorMessage: 'encoder failed' }) };
      }
      return { ok: true, json: async (): Promise<never[]> => [] };
    });
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={makeVideoStore()} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );

    startVideoRender();
    expect(await screen.findByText('Render Failed')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(renderedOutputIds).toEqual(['video-a', 'video-b', 'video-b']));
    completeFirst = true;

    expect(await screen.findByText('1 of 2 renders completed', undefined, { timeout: 3000 })).toBeTruthy();
  });
});

describe('ExportDialog video render retry timing', () => {
  it('retries a failed sibling when Retry is clicked as soon as Render Failed renders', async () => {
    let completeFirst = false;
    const renderedOutputIds: string[] = [];
    mocks.fetch.mockImplementation(async (url: string, options?: { body?: string }) => {
      if (url === '/media/designs/render-video') {
        const composition = JSON.parse(options!.body!).composition;
        renderedOutputIds.push(composition.id);
        return { ok: true, json: async () => ({ id: composition.id === 'video-a' ? 'job-a' : renderedOutputIds.length === 2 ? 'job-b' : 'job-b-retry' }) };
      }
      if (url === '/media/designs/render-video/job-a') {
        return {
          ok: true,
          json: async (): Promise<unknown> => completeFirst
            ? {
                status: 'completed', progress: 100, fileId: 'file-a',
                artifactUrl: '/files/a.mp4', thumbnailUrl: '/files/a.jpg',
              }
            : { status: 'processing', progress: 40 },
        };
      }
      if (url === '/media/designs/render-video/job-b' || url === '/media/designs/render-video/job-b-retry') {
        return { ok: true, json: async () => ({ status: 'failed', errorMessage: 'encoder failed' }) };
      }
      return { ok: true, json: async (): Promise<never[]> => [] };
    });
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={makeVideoStore()} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );

    startVideoRender();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        observer.disconnect();
        reject(new Error('Render Failed never rendered'));
      }, 4000);
      const observer = new MutationObserver(() => {
        if (!screen.queryByText('Render Failed')) return;
        observer.disconnect();
        clearTimeout(timer);
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
        resolve();
      });
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    });

    await waitFor(() => expect(renderedOutputIds).toEqual(['video-a', 'video-b', 'video-b']));
    completeFirst = true;
    expect(await screen.findByText('1 of 2 renders completed', undefined, { timeout: 3000 })).toBeTruthy();
  });
});

describe('ExportDialog video render billing', () => {
  const capMessage = 'Your plan has reached its video export limit.';

  const makeVideoStore = (names: string[] = ['Square', 'Story']) => {
    const store = createDesignerStore(400, 400);
    store.setState({
      designName: 'Summer Launch',
      doc: {
        version: 14,
        mode: 'video',
        outputs: names.map((name, index) => ({
          id: `video-${String.fromCharCode(97 + index)}`,
          formatId: 'custom',
          name,
          width: 400,
          height: 400,
          fps: 30,
          durationMs: 2000,
          tracks: [],
        })),
      } as any,
    });
    return store;
  };

  const renderCalls = () =>
    mocks.fetch.mock.calls.filter(([url]) => url === '/media/designs/render-video');

  const startThreeOutputBatch = async (names: string[]) => {
    const state = { credits: 2, jobs: 0 };
    const store = makeVideoStore(names);
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url === '/media/designs/render-video') {
        if (state.credits <= 0) {
          return { ok: false, status: 402, json: async () => ({ message: capMessage }) };
        }
        state.credits--;
        state.jobs++;
        return { ok: true, status: 200, json: async () => ({ id: `job-${state.jobs}` }) };
      }
      if (url.startsWith('/media/designs/render-video/')) {
        const id = url.split('/').pop();
        return {
          ok: true,
          status: 200,
          json: async (): Promise<unknown> => ({
            status: 'completed',
            progress: 100,
            artifactUrl: `/files/${id}.mp4`,
            thumbnailUrl: `/files/${id}.jpg`,
            fileId: `file-${id}`,
          }),
        };
      }
      return { ok: true, json: async (): Promise<never[]> => [] };
    });
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={store} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Folder' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next: Export 3 file' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start Render' }));
    return { grantCredits: (credits: number) => { state.credits = credits; } };
  };

  const enqueuedOutputIndexes = () =>
    renderCalls().map(([, options]) => JSON.parse(String(options?.body)).outputIndex);

  it('stops at a 402 and keeps the outputs enqueued before the cap polling', async () => {
    const store = makeVideoStore();
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url === '/media/designs/render-video') {
        // First output enqueues; the second hits the video-export cap.
        return renderCalls().length === 1
          ? { ok: true, status: 200, json: async () => ({ id: 'job-a' }) }
          : { ok: false, status: 402, json: async () => ({ message: 'Your plan has reached its video export limit.' }) };
      }
      if (url === '/media/designs/render-video/job-a') {
        return { ok: true, status: 200, json: async () => ({ status: 'rendering', progress: 10 }) };
      }
      return { ok: true, json: async (): Promise<never[]> => [] };
    });
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={store} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Folder' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next: Export 2 file' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start Render' }));

    // The batch stops at the cap instead of posting the remaining output again.
    await waitFor(() => expect(renderCalls()).toHaveLength(2));
    expect(await screen.findByText('Rendering Video')).toBeTruthy();
    // The output enqueued before the cap is recorded and keeps polling.
    await waitFor(() =>
      expect(
        mocks.fetch.mock.calls.some(([url]) => url === '/media/designs/render-video/job-a'),
      ).toBe(true),
    );
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('leaves the user on Start Render when the first output hits the cap', async () => {
    const store = makeVideoStore();
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url === '/media/designs/render-video') {
        return { ok: false, status: 402, json: async () => ({ message: 'Your plan has reached its video export limit.' }) };
      }
      return { ok: true, json: async (): Promise<never[]> => [] };
    });
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={store} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Folder' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next: Export 2 file' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start Render' }));

    await waitFor(() => expect(renderCalls()).toHaveLength(1));
    const start = await screen.findByRole('button', { name: 'Start Render' });
    expect(start).toHaveProperty('disabled', false);
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('records the outputs refused at the cap as skipped instead of Render Complete', async () => {
    await startThreeOutputBatch(['Square', 'Story', 'Banner']);

    await waitFor(() => expect(renderCalls()).toHaveLength(3));
    expect(await screen.findByText('Render Partially Complete')).toBeTruthy();
    expect(screen.getByText('1 of 3 renders skipped')).toBeTruthy();
    expect(screen.getByText(capMessage)).toBeTruthy();
    expect(await screen.findByRole('link', { name: 'Square' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Story' })).toBeTruthy();
    expect(screen.queryByText('Render Complete')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Banner' })).toBeNull();
  });

  it('retries only the output refused at the cap and keeps the completed renders', async () => {
    const { grantCredits } = await startThreeOutputBatch(['Square', 'Story', 'Banner']);

    await waitFor(() => expect(renderCalls()).toHaveLength(3));
    expect(await screen.findByText('Render Partially Complete')).toBeTruthy();

    grantCredits(1);
    fireEvent.click(screen.getByRole('button', { name: 'Retry skipped' }));

    await waitFor(() => expect(renderCalls()).toHaveLength(4));
    // The only extra POST is the skipped third output; A and B were not
    // re-enqueued (which would have charged them twice).
    expect(enqueuedOutputIndexes()).toEqual([0, 1, 2, 2]);
    expect(await screen.findByText('Render Complete', {}, { timeout: 4000 })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Square' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Story' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Banner' })).toBeTruthy();
  });

  it('resumes only the skipped output from Back then Start Render', async () => {
    const { grantCredits } = await startThreeOutputBatch(['Square', 'Story', 'Banner']);

    await waitFor(() => expect(renderCalls()).toHaveLength(3));
    expect(await screen.findByText('Render Partially Complete')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    grantCredits(1);
    fireEvent.click(screen.getByRole('button', { name: 'Start Render' }));

    await waitFor(() => expect(renderCalls()).toHaveLength(4));
    expect(enqueuedOutputIndexes()).toEqual([0, 1, 2, 2]);
    expect(await screen.findByText('Render Complete', {}, { timeout: 4000 })).toBeTruthy();
  });
});

describe('ExportDialog duplicate output names', () => {
  it('keeps unique basenames unchanged and disambiguates sanitized collisions', () => {
    expect(outputExportFileBases([
      { name: 'A', width: 400, height: 400 },
      { name: 'B', width: 600, height: 400 },
    ])).toEqual(['A', 'B']);
    expect(outputExportFileBases([
      { name: 'A B', width: 400, height: 400 },
      { name: 'A_B', width: 400, height: 400 },
    ])).toEqual(['A_B_400x400_1', 'A_B_400x400_2']);
    expect(outputExportFileBases([
      { name: 'A', width: 400, height: 400 },
      { name: 'A', width: 400, height: 400 },
      { name: 'A_400x400_1', width: 400, height: 400 },
    ])).toEqual(['A_400x400_2', 'A_400x400_3', 'A_400x400_1']);
  });

  it('uploads distinct filenames for legacy duplicate custom outputs with the same dimensions', async () => {
    const store = makeStore();
    store.setState((state) => ({
      designId: 'design-1',
      doc: {
        ...state.doc,
        outputs: state.doc.outputs.map((output) => ({
          ...output,
          formatId: 'custom',
          name: 'Custom size',
          width: 400,
          height: 400,
        })),
      },
    }));
    mocks.upload.mockImplementation((_endpoint, formData) => {
      const name = (formData.get('file') as File).name;
      return Promise.resolve({ id: name, path: `/files/${name}` });
    });
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={store} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Folder' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next: Export 2 file' }));
    await waitFor(() => expect(mocks.render).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole('button', { name: 'Export 2 file' }));
    expect(await screen.findByText('Saved to /files')).toBeTruthy();

    const names = mocks.upload.mock.calls.map(([, formData]) => (formData.get('file') as File).name);
    expect(names).toEqual([
      'Test - Custom_size_400x400_1.png',
      'Test - Custom_size_400x400_2.png',
    ]);
    expect(mocks.upload.mock.calls.map(([, formData]) => ({
      designId: formData.get('designId'),
      outputId: formData.get('outputId'),
      formatId: formData.get('formatId'),
      pageNumber: formData.get('pageNumber'),
    }))).toEqual([
      { designId: 'design-1', outputId: 'out-a', formatId: 'custom', pageNumber: '0' },
      { designId: 'design-1', outputId: 'out-b', formatId: 'custom', pageNumber: '0' },
    ]);
  });

  it('stamps every exported page with its own page number', async () => {
    const store = makeSingleOutputStore();
    store.setState((state) => ({
      designId: 'design-1',
      doc: {
        ...state.doc,
        outputs: [{
          ...state.doc.outputs[0],
          formatId: 'ig-portrait',
          pages: [{ id: 'page-two', children: [] }],
        }],
      },
    }));
    mocks.upload.mockImplementation((_endpoint, formData) => {
      const name = (formData.get('file') as File).name;
      return Promise.resolve({ id: name, path: `/files/${name}` });
    });
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={store} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Folder' }));
    fireEvent.click(screen.getByRole('button', { name: /Next: Export \d+ file/ }));
    await screen.findByRole('img', { name: 'Output 1' });
    fireEvent.click(screen.getByRole('button', { name: /^Export \d+ file$/ }));
    expect(await screen.findByText('Saved to /files')).toBeTruthy();

    expect(mocks.upload.mock.calls.map(([, formData]) => ({
      designId: formData.get('designId'),
      outputId: formData.get('outputId'),
      formatId: formData.get('formatId'),
      pageNumber: formData.get('pageNumber'),
    }))).toEqual([
      { designId: 'design-1', outputId: 'out-a', formatId: 'ig-portrait', pageNumber: '0' },
      { designId: 'design-1', outputId: 'out-a', formatId: 'ig-portrait', pageNumber: '1' },
    ]);
  });

  it('counts every selected page in the export actions', async () => {
    const store = makeSingleOutputStore();
    store.setState((state) => ({
      doc: {
        ...state.doc,
        outputs: [{
          ...state.doc.outputs[0],
          pages: [{ id: 'page-two', children: [] }],
        }],
      },
    }));
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={store} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Folder' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next: Export 2 file' }));
    await screen.findByRole('img', { name: 'Output 1' });
    expect(screen.getByRole('button', { name: 'Export 2 file' })).toBeTruthy();
  });

  it('counts one combined file when every selected output is a PDF', async () => {
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={makeStore()} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );
    for (const select of screen.getAllByRole('combobox')) {
      fireEvent.change(select, { target: { value: 'pdf' } });
    }
    fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Folder' }));
    expect(await screen.findByRole('button', { name: 'Next: Export 1 file' })).toBeTruthy();
  });
});

describe('ExportDialog video format selection', () => {
  const renderVideoDialog = () => {
    const store = createDesignerStore();
    store.getState().setMode('video');
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={store} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );
  };

  const openFinalVideoOptions = () => {
    fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Folder' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next: Export 1 file' }));
  };

  it('uses the final format selection in the render request', async () => {
    mocks.fetch.mockImplementation(async (url: string) => ({
      ok: true,
      json: async (): Promise<unknown> => url === '/media/designs/render-video' ? { id: 'job-1' } : [],
    }));
    renderVideoDialog();
    openFinalVideoOptions();

    fireEvent.click(screen.getByRole('button', { name: 'WEBM' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start Render' }));

    await waitFor(() => {
      const call = mocks.fetch.mock.calls.find(([url]) => url === '/media/designs/render-video');
      expect(call).toBeDefined();
      expect(JSON.parse(call?.[1].body).format).toBe('webm');
    });
  });

  it('reflects the initial format selection on the final options screen', async () => {
    renderVideoDialog();
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'gif' } });
    openFinalVideoOptions();

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'GIF' }).className).toContain('bg-designerAccent');
      expect(screen.getByRole('button', { name: 'MP4' }).className).not.toContain('bg-designerAccent');
    });
  });
});

describe('ExportDialog video render billing', () => {
  const makeVideoStore = () => {
    const store = createDesignerStore(400, 400);
    store.setState({
      designName: 'Summer Launch',
      doc: {
        version: 14,
        mode: 'video',
        outputs: [
          { id: 'video-a', formatId: 'custom', name: 'Square', width: 400, height: 400, fps: 30, durationMs: 2000, tracks: [] },
          { id: 'video-b', formatId: 'custom', name: 'Story', width: 400, height: 400, fps: 30, durationMs: 2000, tracks: [] },
        ],
      } as any,
    });
    return store;
  };

  it('stops the batch at a 402 instead of re-prompting once per output', async () => {
    const store = makeVideoStore();
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url === '/media/designs/render-video') {
        return { ok: false, status: 402, json: async () => ({ message: 'Your plan has reached its video export limit.' }) };
      }
      return { ok: true, json: async (): Promise<never[]> => [] };
    });
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ExportDialog store={store} initialAction="save" onClose={vi.fn()} />
      </SWRConfig>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Next: Choose Folder' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next: Export 2 file' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start Render' }));

    // One POST hits the cap; the second output is never posted, and the app-wide
    // dialog owns the message instead of a per-output toast.
    const renderCalls = () =>
      mocks.fetch.mock.calls.filter(([url]) => url === '/media/designs/render-video');
    await waitFor(() => expect(renderCalls()).toHaveLength(1));
    expect(mocks.toast).not.toHaveBeenCalled();
    // The user stays on the options step so they can resume after upgrading.
    expect(await screen.findByRole('button', { name: 'Start Render' })).toHaveProperty('disabled', false);
  });
});
