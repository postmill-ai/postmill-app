import React from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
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
  dropzoneOptions: { current: null as any },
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

vi.mock('@uppy/react', () => ({
  Dashboard: () => (
    <div>
      <button type="button">browse files</button>
      <input type="file" aria-label="browse files" className="hidden" />
    </div>
  ),
}));

vi.mock('react-dropzone', () => ({
  useDropzone: (options: any) => {
    mocks.dropzoneOptions.current = options;
    return { getRootProps: () => ({}), isDragActive: false };
  },
}));

vi.mock(
  '@postmill-ai/frontend/components/composer/ghost-completion/use-ghost-completion',
  () => ({ useGhostCompletion: (): undefined => undefined })
);

vi.mock('@postmill-ai/frontend/components/files/file.component', () => ({
  MultiFileComponent: (): null => null,
}));

vi.mock('@postmill-ai/frontend/components/launches/up.down.arrow', () => ({
  UpDownArrow: (): null => null,
}));

vi.mock('@postmill-ai/frontend/components/composer/add.post.button', () => ({
  AddPostButton: (): null => null,
}));

vi.mock('@postmill-ai/frontend/components/composer/toolbar-dropdown', () => ({
  ToolbarDropdown: (): null => null,
  MenuItem: (): null => null,
  FormatIcon: (): null => null,
}));

vi.mock('@postmill-ai/frontend/components/signature', () => ({
  SignatureBox: (): null => null,
}));

const file = { name: 'photo.png', size: 12, type: 'image/png' } as File;
const warning =
  "Media can't be added to this field. Add it to your post instead.";

const renderEditor = (props: Partial<React.ComponentProps<typeof Editor>> = {}) =>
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

describe('Editor media uploads', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.fetch.mockResolvedValue({ ok: true, json: async () => ({}) });
    mocks.uploaderOptions.current = null;
    mocks.dropzoneOptions.current = null;
  });

  afterEach(() => {
    cleanup();
  });

  it('exposes no local file picker when the field cannot store media', () => {
    const { container, queryByRole } = renderEditor({ disableMedia: true });

    expect(queryByRole('button', { name: /browse files/i })).toBeNull();
    expect(container.querySelector('input[type="file"]')).toBeNull();
  });

  it('exposes the local file picker when the field accepts media', () => {
    const { container, queryByRole } = renderEditor({
      appendImages: vi.fn(),
    });

    expect(queryByRole('button', { name: /browse files/i })).not.toBeNull();
    expect(container.querySelector('input[type="file"]')).not.toBeNull();
  });

  it('warns instead of uploading when the field cannot store media', () => {
    renderEditor({ disableMedia: true });

    act(() => mocks.dropzoneOptions.current.onDrop([file]));

    expect(mocks.addFile).not.toHaveBeenCalled();
    expect(mocks.show).toHaveBeenCalledWith(warning, 'warning');
  });

  it('warns instead of uploading when a file is pasted into a field without media', () => {
    const { container } = renderEditor({ disableMedia: true });
    const editable = container.querySelector('[contenteditable="true"]');

    fireEvent.paste(editable as HTMLElement, {
      clipboardData: {
        items: [{ kind: 'file', getAsFile: () => file }],
        types: [],
        getData: () => '',
      },
    });

    expect(mocks.addFile).not.toHaveBeenCalled();
    expect(mocks.show).toHaveBeenCalledWith(warning, 'warning');
  });

  it('warns instead of uploading when a file is dropped without an append handler', () => {
    // No explicit disableMedia: a missing appendImages must be treated as
    // disabled on its own, so a future caller cannot repeat the original throw.
    renderEditor({});

    act(() => mocks.dropzoneOptions.current.onDrop([file]));

    expect(mocks.addFile).not.toHaveBeenCalled();
    expect(mocks.show).toHaveBeenCalledWith(warning, 'warning');
  });

  it('surfaces a completed upload with a durable Files notice when no append handler exists', async () => {
    // No explicit disableMedia: a missing appendImages must be treated as
    // disabled on its own, so a future caller cannot repeat the original throw.
    renderEditor({});

    expect(() =>
      mocks.uploaderOptions.current.onUploadSuccess([{ id: 'saved' }])
    ).not.toThrow();
    // The uploader prunes only the completed batch; clearing the queue here
    // would drop a second batch that is still queued or uploading.
    expect(mocks.clear).not.toHaveBeenCalled();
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
    await waitFor(() =>
      expect(mocks.fetch).toHaveBeenCalledWith('/files/saved-notice', {
        method: 'POST',
        body: JSON.stringify({ fileIds: ['saved'] }),
      })
    );
  });

  it('surfaces a completed upload with a durable Files notice when media is disabled', async () => {
    const appendImages = vi.fn();
    renderEditor({ disableMedia: true, appendImages });

    mocks.uploaderOptions.current.onUploadSuccess([{ id: 'saved' }]);

    expect(appendImages).not.toHaveBeenCalled();
    expect(mocks.clear).not.toHaveBeenCalled();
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
    await waitFor(() =>
      expect(mocks.fetch).toHaveBeenCalledWith('/files/saved-notice', {
        method: 'POST',
        body: JSON.stringify({ fileIds: ['saved'] }),
      })
    );
  });

  it('surfaces a media-disabled completion without dropping a queued second batch', async () => {
    renderEditor({ disableMedia: true });

    mocks.uploaderOptions.current.onUploadSuccess([{ id: 'first' }]);
    mocks.uploaderOptions.current.onUploadSuccess([{ id: 'second' }]);

    await waitFor(() => {
      expect(mocks.fetch).toHaveBeenCalledWith('/files/saved-notice', {
        method: 'POST',
        body: JSON.stringify({ fileIds: ['first'] }),
      });
      expect(mocks.fetch).toHaveBeenCalledWith('/files/saved-notice', {
        method: 'POST',
        body: JSON.stringify({ fileIds: ['second'] }),
      });
    });
    expect(mocks.clear).not.toHaveBeenCalled();
  });

  it('uploads and appends media when the field supports it', () => {
    const appendImages = vi.fn();
    renderEditor({ appendImages });

    act(() => mocks.dropzoneOptions.current.onDrop([file]));
    expect(mocks.addFile).toHaveBeenCalledWith(file);
    expect(mocks.show).not.toHaveBeenCalled();

    mocks.uploaderOptions.current.onUploadSuccess([{ id: 'saved' }]);
    expect(appendImages).toHaveBeenCalledWith([{ id: 'saved' }]);
    // Uppy prunes the completed batch itself; clearing here would discard a
    // second batch that is still queued or uploading.
    expect(mocks.clear).not.toHaveBeenCalled();
  });

  it('resets loading when a dropped file is rejected before upload starts', () => {
    renderEditor({ appendImages: vi.fn() });
    mocks.addFile.mockImplementationOnce(() => {
      throw new Error('Cannot add the file because onBeforeFileAdded returned false.');
    });

    act(() => mocks.dropzoneOptions.current.onDrop([file]));
    // A rejected addFile starts no upload run, so no onEnd arrives to clear the
    // loading guard. The next drop must still be accepted.
    act(() => mocks.dropzoneOptions.current.onDrop([file]));

    expect(mocks.addFile).toHaveBeenCalledTimes(2);
    expect(mocks.show).not.toHaveBeenCalledWith(
      'Upload current in progress, please wait and then try again.',
      'warning'
    );
  });

  it('resets loading when a pasted file is rejected before upload starts', () => {
    const { container } = renderEditor({ appendImages: vi.fn() });
    const editable = container.querySelector('[contenteditable="true"]');
    mocks.addFile.mockImplementationOnce(() => {
      throw new Error('Cannot add the file because onBeforeFileAdded returned false.');
    });

    fireEvent.paste(editable as HTMLElement, {
      clipboardData: {
        items: [{ kind: 'file', getAsFile: () => file }],
        types: [],
        getData: () => '',
      },
    });
    act(() => mocks.dropzoneOptions.current.onDrop([file]));

    expect(mocks.addFile).toHaveBeenCalledTimes(2);
    expect(mocks.show).not.toHaveBeenCalledWith(
      'Upload current in progress, please wait and then try again.',
      'warning'
    );
  });

  it('surfaces saved media when the host append handler throws', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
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
    expect(
      screen.getByRole('link', { name: 'Open Files' }).getAttribute('href')
    ).toBe('/files');
    expect(mocks.clear).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('keeps the removed-target warning when appendImages reports the target was deleted', () => {
    const appendImages = vi.fn().mockReturnValue(false);
    renderEditor({ appendImages });

    act(() =>
      mocks.uploaderOptions.current.onUploadSuccess([{ id: 'file-4' }])
    );

    expect(appendImages).toHaveBeenCalledWith([{ id: 'file-4' }]);
    expect(mocks.show).toHaveBeenCalledWith(
      'The post this upload belonged to was removed, so the attachment was not added to another post.',
      'warning'
    );
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.clear).not.toHaveBeenCalled();
  });
});
