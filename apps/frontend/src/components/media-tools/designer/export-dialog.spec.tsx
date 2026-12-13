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
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => null,
}));
vi.mock('@postmill-ai/frontend/components/composer/store', () => {
  const state = { selectedIntegrations: [] };
  return {
    useLaunchStore: Object.assign(
      (selector: (value: typeof state) => unknown) => selector(state),
      { getState: () => state },
    ),
  };
});
vi.mock('@postmill-ai/frontend/components/composer/picks.socials.component', () => ({
  PicksSocialsComponent: () => null,
}));
vi.mock('@postmill-ai/frontend/components/shared/provider-icon', () => ({
  default: () => null,
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('react-konva', () => ({
  Stage: () => null,
  Layer: () => null,
  Rect: () => null,
  Group: () => null,
}));
vi.mock('./export-format', async (importOriginal) => ({
  ...await importOriginal<typeof import('./export-format')>(),
  renderOutputWithFallback: mocks.render,
  renderPdfWithDiagnostics: mocks.pdf,
  uploadExportBlob: mocks.upload,
}));
vi.mock('./panels/use-brand-colors', () => ({ useBrandColors: () => [] }));
vi.mock('./panels/use-brand-fonts', () => ({ useBrandFonts: () => [] }));
vi.mock('./brand-compliance', () => ({ getBrandViolations: () => [] }));
vi.mock('./design-preflight', () => ({
  analyzeDesignerPreflight: () => ({ findings: [], unassessed: { contrast: 0, text: 0, geometry: 0 } }),
}));
vi.mock('./export-preflight', () => ({ ExportPreflight: () => null }));
vi.mock('./preflight-navigation', () => ({ openDesignerPreflightFinding: vi.fn() }));
vi.mock('./designer', () => ({ getThumbnailDataUrl: vi.fn() }));
vi.mock('./elements', () => ({
  CanvasElements: () => null,
  gradientFillProps: vi.fn(),
  getImageNaturalSize: vi.fn(),
}));
vi.mock('./textures', () => ({ textureFillProps: vi.fn() }));
vi.mock('./export-background', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./export-background')>()),
  ExportBackgroundImage: () => null,
}));
vi.mock('@postmill-ai/nestjs-libraries/media/designer-doc/svg-export', () => ({
  layersNeedingRaster: () => [],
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

beforeEach(() => {
  mocks.fetch.mockReset().mockImplementation(async () => ({ ok: true, json: async () => [] }));
  mocks.render.mockReset().mockImplementation(async (_doc, output, format, quality, scale) => ({
    blob: new Blob([output.id]),
    usedFormat: format,
    usedQuality: quality,
    usedScale: scale,
  }));
  mocks.pdf.mockReset().mockResolvedValue(new Blob(['pdf']));
  mocks.upload.mockReset();
  mocks.toast.mockReset();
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
    fireEvent.click(screen.getByRole('button', { name: 'Next: Export 2 file' }));
    fireEvent.click(screen.getByRole('button', { name: 'Export 2 file' }));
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
  });

  it('lets an active upload settle on unmount and cancels only the remaining queue', async () => {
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
    expect(renderSignal?.aborted).toBe(false);
    finishUpload({ id: 'a', path: '/files/a.jpg' });
    await waitFor(() => expect(renderSignal?.aborted).toBe(true));
    expect(mocks.upload).toHaveBeenCalledTimes(1);
    expect(mocks.render).toHaveBeenCalledTimes(1);
    expect(mocks.toast).not.toHaveBeenCalled();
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
  });
});
