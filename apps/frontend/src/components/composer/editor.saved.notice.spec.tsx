import React from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Editor } from './editor';

vi.hoisted(() => {
  // Node 26 exposes localStorage only behind a flag and jsdom's storage is not
  // wired to the global in this suite; the composer store reads it at import time.
  if (typeof globalThis.localStorage === 'undefined') {
    const values = new Map<string, string>();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
        clear: () => values.clear(),
      },
    });
  }
});

const mocks = vi.hoisted(() => ({
  addFile: vi.fn(),
  clear: vi.fn(),
  show: vi.fn(),
  fetch: vi.fn(),
  uploaderOptions: { current: null as any },
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (key: string, fallback?: string, options?: Record<string, unknown>) =>
      fallback
        ? String(fallback).replace(/\{\{(\w+)\}\}/g, (_, name) =>
            String(options?.[name] ?? '')
          )
        : key,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mocks.show }),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));

vi.mock('@postmill-ai/frontend/components/layout/use-ai-active', () => ({
  useAiActive: () => false,
}));

vi.mock(
  '@postmill-ai/frontend/components/launches/helpers/use.existing.data',
  () => ({ useExistingData: () => ({}) })
);

vi.mock('@postmill-ai/frontend/components/files/new.uploader', () => ({
  useUppyUploader: (options: any) => {
    mocks.uploaderOptions.current = options;
    return { addFile: mocks.addFile, clear: mocks.clear };
  },
}));

vi.mock('@uppy/react', () => ({ Dashboard: () => null }));

vi.mock('react-dropzone', () => ({
  useDropzone: () => ({ getRootProps: () => ({}), isDragActive: false }),
}));

vi.mock(
  '@postmill-ai/frontend/components/composer/ghost-completion/use-ghost-completion',
  () => ({ useGhostCompletion: () => undefined })
);

vi.mock('@postmill-ai/frontend/components/files/file.component', () => ({
  MultiFileComponent: () => null,
}));

vi.mock('@postmill-ai/frontend/components/launches/up.down.arrow', () => ({
  UpDownArrow: () => null,
}));

vi.mock('@postmill-ai/frontend/components/composer/add.post.button', () => ({
  AddPostButton: () => null,
}));

vi.mock('@postmill-ai/frontend/components/composer/toolbar-dropdown', () => ({
  ToolbarDropdown: () => null,
  MenuItem: () => null,
  FormatIcon: () => null,
}));

vi.mock('@postmill-ai/frontend/components/signature', () => ({
  SignatureBox: () => null,
}));

const renderEditor = (props: React.ComponentProps<typeof Editor>) =>
  render(
    <Editor
      comments={true}
      chars={{}}
      selectedIntegration={[]}
      onChange={() => {}}
      value=""
      totalPosts={1}
      dummy={true}
      {...props}
    />
  );

describe('Editor saved-media notice', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.fetch.mockResolvedValue({ ok: true, json: async () => ({}) });
    mocks.uploaderOptions.current = null;
  });

  afterEach(() => {
    cleanup();
  });

  it('does not throw when a completed upload has no append handler', () => {
    renderEditor({});

    expect(() =>
      mocks.uploaderOptions.current.onUploadSuccess([
        { id: 'file-1' },
        { id: 'file-2' },
      ])
    ).not.toThrow();

    expect(mocks.clear).toHaveBeenCalledTimes(1);
  });

  it('surfaces a completed upload from a media-disabled field such as the thread finisher', async () => {
    renderEditor({ disableMedia: true });

    expect(() =>
      mocks.uploaderOptions.current.onUploadSuccess([{ id: 'finisher-file' }])
    ).not.toThrow();

    await waitFor(() =>
      expect(mocks.fetch).toHaveBeenCalledWith('/files/saved-notice', {
        method: 'POST',
        body: JSON.stringify({ fileIds: ['finisher-file'] }),
      })
    );
    expect(mocks.show).toHaveBeenCalledTimes(1);
    expect(mocks.show).toHaveBeenCalledWith(
      'Media was saved to Files because this field cannot attach it.',
      'warning',
      '/files',
      'Open Files'
    );
    expect(
      await screen.findByText(
        /1 upload\(s\) were saved to Files because this field cannot attach media/
      )
    ).toBeTruthy();
    expect(mocks.clear).toHaveBeenCalledTimes(1);
  });

  it('toasts a Files link and records a persistent notice for saved media', async () => {
    renderEditor({});

    mocks.uploaderOptions.current.onUploadSuccess([{ id: 'file-1' }]);

    await waitFor(() =>
      expect(mocks.fetch).toHaveBeenCalledWith('/files/saved-notice', {
        method: 'POST',
        body: JSON.stringify({ fileIds: ['file-1'] }),
      })
    );
    expect(mocks.show).toHaveBeenCalledWith(
      'Media was saved to Files because this field cannot attach it.',
      'warning',
      '/files',
      'Open Files'
    );
    expect(
      await screen.findByText(
        /1 upload\(s\) were saved to Files because this field cannot attach media/
      )
    ).toBeTruthy();
    expect(
      screen.getByRole('link', { name: 'Open Files' }).getAttribute('href')
    ).toBe('/files');
  });

  it('surfaces the saved media when the host append handler throws', async () => {
    renderEditor({
      appendImages: () => {
        throw new Error('append failed');
      },
    });

    expect(() =>
      mocks.uploaderOptions.current.onUploadSuccess([{ id: 'file-9' }])
    ).not.toThrow();

    await waitFor(() =>
      expect(mocks.fetch).toHaveBeenCalledWith('/files/saved-notice', {
        method: 'POST',
        body: JSON.stringify({ fileIds: ['file-9'] }),
      })
    );
    expect(mocks.show).toHaveBeenCalledWith(
      'Media was saved to Files because this field cannot attach it.',
      'warning',
      '/files',
      'Open Files'
    );
    expect(
      await screen.findByText(
        /1 upload\(s\) were saved to Files because this field cannot attach media/
      )
    ).toBeTruthy();
    expect(mocks.clear).toHaveBeenCalledTimes(1);
  });

  it('still appends normally when the field supports media', () => {
    const appendImages = vi.fn();
    renderEditor({ appendImages });

    act(() =>
      mocks.uploaderOptions.current.onUploadSuccess([{ id: 'file-3' }])
    );

    expect(appendImages).toHaveBeenCalledWith([{ id: 'file-3' }]);
    expect(mocks.show).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
    // Uppy prunes the completed batch itself; clearing here would discard a
    // second batch that is still queued or uploading.
    expect(mocks.clear).not.toHaveBeenCalled();
  });

  it('keeps the toast and inline notice when the notice request fails', async () => {
    mocks.fetch.mockRejectedValue(new Error('offline'));
    renderEditor({});

    mocks.uploaderOptions.current.onUploadSuccess([{ id: 'file-4' }]);

    await waitFor(() => expect(mocks.fetch).toHaveBeenCalled());
    expect(mocks.show).toHaveBeenCalled();
    expect(
      await screen.findByText(
        /1 upload\(s\) were saved to Files because this field cannot attach media/
      )
    ).toBeTruthy();
    expect(mocks.clear).toHaveBeenCalledTimes(1);
  });
});
