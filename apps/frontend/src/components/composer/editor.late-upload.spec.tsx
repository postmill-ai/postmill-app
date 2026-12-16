import React from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  // jsdom in this runner does not expose localStorage; the composer store reads
  // the timezone from it at module import time.
  if (typeof globalThis.localStorage === 'undefined') {
    const values = new Map<string, string>();
    Object.defineProperty(globalThis, 'localStorage', {
      value: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
        clear: () => values.clear(),
      },
    });
  }
  return {
    uploaderOptions: null as null | {
      onUploadSuccess: (result: any[]) => void;
      onLateSavedMedia: (result: any[]) => void;
    },
    toaster: { show: vi.fn() },
    fetch: vi.fn(),
    queue: new Set<string>(),
    editor: {
      commands: { focus: () => undefined, insertContent: () => undefined },
      isFocused: false,
      getHTML: () => '',
      setEditable: () => undefined,
    },
  };
});

const fakeUppy = {
  addFile: vi.fn(),
  getFiles: () => [...h.queue].map((id) => ({ id })),
  clear: vi.fn(),
};

vi.mock('@postmill-ai/frontend/components/files/new.uploader', () => ({
  useUppyUploader: (options: any) => {
    h.uploaderOptions = options;
    return fakeUppy;
  },
}));

vi.mock('@uppy/react', () => ({ Dashboard: () => null }));
vi.mock('emoji-picker-react', () => ({
  default: () => null,
  Theme: { DARK: 'dark' },
}));
vi.mock('@tiptap/react', () => ({
  useEditor: () => h.editor,
  EditorContent: () => null,
  Extension: { create: (config: any) => config },
  mergeAttributes: (...args: any[]) => args,
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback || key,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => h.toaster,
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => h.fetch,
}));
vi.mock(
  '@postmill-ai/frontend/components/composer/ghost-completion/use-ghost-completion',
  () => ({
    useGhostCompletion: () => undefined,
  })
);
vi.mock(
  '@postmill-ai/frontend/components/composer/ghost-completion/ghost-completion.extension',
  () => ({
    GhostCompletion: {},
  })
);
vi.mock('@postmill-ai/frontend/components/layout/use-ai-active', () => ({
  useAiActive: () => false,
}));
vi.mock(
  '@postmill-ai/frontend/components/launches/helpers/use.existing.data',
  () => ({ useExistingData: () => ({}) })
);
vi.mock('@postmill-ai/frontend/components/files/file.component', () => ({
  MultiFileComponent: () => null,
}));
vi.mock('@postmill-ai/frontend/components/composer/add.post.button', () => ({
  AddPostButton: () => null,
}));
vi.mock('@postmill-ai/frontend/components/composer/toolbar-dropdown', () => ({
  ToolbarDropdown: () => null,
  MenuItem: () => null,
  FormatIcon: () => null,
}));
vi.mock('@postmill-ai/frontend/components/composer/bold.text', () => ({
  BoldText: () => null,
}));
vi.mock('@postmill-ai/frontend/components/composer/u.text', () => ({
  UText: () => null,
}));
vi.mock('@postmill-ai/frontend/components/composer/bullets.component', () => ({
  Bullets: () => null,
}));
vi.mock('@postmill-ai/frontend/components/composer/heading.component', () => ({
  HeadingComponent: () => null,
}));
vi.mock('@postmill-ai/frontend/components/signature', () => ({
  SignatureBox: () => null,
}));

import { Editor } from './editor';
import { useLaunchStore } from './store';

const editorElement = ({
  appendImages = vi.fn().mockReturnValue(true),
}: {
  appendImages?: ReturnType<typeof vi.fn>;
} = {}) => (
  <Editor
    comments
    totalPosts={1}
    value=""
    onChange={vi.fn()}
    appendImages={appendImages}
    selectedIntegration={[]}
    dummy={false}
    chars={{}}
  />
);

beforeEach(() => {
  h.uploaderOptions = null;
  h.queue = new Set(['batch-a', 'batch-b']);
  h.toaster.show.mockClear();
  h.fetch.mockReset();
  h.fetch.mockResolvedValue({ ok: true, json: async () => ({ notified: true }) });
  fakeUppy.clear.mockClear();
  useLaunchStore.getState().reset();
});

afterEach(() => {
  cleanup();
  useLaunchStore.getState().reset();
});

describe('composer upload completion after leaving the composer', () => {
  it('attaches a batch that finishes while the editor is still mounted', () => {
    const appendImages = vi.fn().mockReturnValue(true);
    render(editorElement({ appendImages }));

    const uploaded = [{ id: 'media-a', name: 'a.png' }];
    act(() => {
      h.uploaderOptions!.onUploadSuccess(uploaded);
    });

    expect(appendImages).toHaveBeenCalledWith(uploaded);
    expect(h.toaster.show).not.toHaveBeenCalled();
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('shows a Files notice and records a persistent in-app notification when the target post is gone', async () => {
    const appendImages = vi.fn().mockReturnValue(false);
    render(editorElement({ appendImages }));

    act(() => {
      h.uploaderOptions!.onUploadSuccess([
        { id: 'media-a', name: 'a.png' },
        { id: 'media-b', name: 'b.png' },
      ]);
    });

    expect(appendImages).toHaveBeenCalled();
    expect(h.toaster.show).toHaveBeenCalledWith(
      expect.stringContaining('finished uploading to Files'),
      'warning',
      '/files',
      'Open Files'
    );

    await waitFor(() =>
      expect(h.fetch).toHaveBeenCalledWith(
        '/files/saved-notice',
        expect.objectContaining({ method: 'POST' })
      )
    );
    const call = h.fetch.mock.calls.find(
      ([url]: any[]) => url === '/files/saved-notice'
    );
    expect(JSON.parse(call![1].body)).toEqual({
      fileIds: ['media-a', 'media-b'],
    });
  });

  it('notifies through onLateSavedMedia when a detached host reports saved rows', async () => {
    render(editorElement());

    act(() => {
      h.uploaderOptions!.onLateSavedMedia([
        { id: 'media-a', name: 'a.png' },
      ]);
    });

    expect(h.toaster.show).toHaveBeenCalledWith(
      expect.stringContaining('finished uploading to Files'),
      'warning',
      '/files',
      'Open Files'
    );
    await waitFor(() =>
      expect(h.fetch).toHaveBeenCalledWith(
        '/files/saved-notice',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ fileIds: ['media-a'] }),
        })
      )
    );
  });

  it('records every id for a late-saved batch larger than 50 files in one notice', async () => {
    const appendImages = vi.fn().mockReturnValue(false);
    render(editorElement({ appendImages }));
    const uploaded = Array.from({ length: 51 }, (_, i) => ({
      id: `media-${i + 1}`,
      name: `file-${i + 1}.png`,
    }));

    act(() => {
      h.uploaderOptions!.onUploadSuccess(uploaded);
    });

    expect(h.toaster.show).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(h.fetch).toHaveBeenCalledTimes(1));
    const [url, init] = h.fetch.mock.calls[0];
    expect(url).toBe('/files/saved-notice');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      fileIds: uploaded.map((file) => file.id),
    });
  });

  it('does not announce a completion that carried no saved file row', async () => {
    const appendImages = vi.fn().mockReturnValue(false);
    render(editorElement({ appendImages }));

    act(() => {
      h.uploaderOptions!.onUploadSuccess([{ message: 'Payment required' }]);
    });

    expect(h.toaster.show).toHaveBeenCalledWith(
      expect.stringContaining('post this upload belonged to was removed'),
      'warning'
    );
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('still shows the toast when the persistent-notice request fails', async () => {
    h.fetch.mockRejectedValueOnce(new Error('offline'));
    const appendImages = vi.fn().mockReturnValue(false);
    render(editorElement({ appendImages }));

    act(() => {
      h.uploaderOptions!.onUploadSuccess([{ id: 'media-a', name: 'a.png' }]);
    });

    expect(h.toaster.show).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(h.fetch).toHaveBeenCalledTimes(1));
  });
});
