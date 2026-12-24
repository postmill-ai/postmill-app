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
      onLateSavedMedia?: (result: any[]) => void;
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

vi.mock('@uppy/react', () => ({ Dashboard: (): null => null }));
vi.mock('emoji-picker-react', () => ({
  default: (): null => null,
  Theme: { DARK: 'dark' },
}));
vi.mock('@tiptap/react', () => ({
  useEditor: () => h.editor,
  EditorContent: (): null => null,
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
    useGhostCompletion: (): undefined => undefined,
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
vi.mock('@postmill-ai/frontend/components/files/file.component', () => ({
  MultiFileComponent: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/composer/add.post.button', () => ({
  AddPostButton: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/composer/toolbar-dropdown', () => ({
  ToolbarDropdown: (): null => null,
  MenuItem: (): null => null,
  FormatIcon: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/composer/bold.text', () => ({
  BoldText: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/composer/u.text', () => ({
  UText: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/composer/bullets.component', () => ({
  Bullets: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/composer/heading.component', () => ({
  HeadingComponent: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/signature', () => ({
  SignatureBox: (): null => null,
}));

import { Editor } from './editor';
import { useLaunchStore } from './store';

const editorElement = ({
  appendImages = vi.fn(),
  postId = 'post-1',
  draftIntegrationId,
}: {
  appendImages?: (value: any[]) => boolean | void;
  postId?: string;
  draftIntegrationId?: string;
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
    postId={postId}
    draftIntegrationId={draftIntegrationId}
  />
);

const seedGlobalDraft = (postId = 'post-1') => {
  useLaunchStore.setState({
    current: 'global',
    global: [{ id: postId, key: postId, content: '', delay: 0, media: [] }],
    internal: [],
  });
};

const renderEditor = (options: Parameters<typeof editorElement>[0] = {}) => {
  const view = render(editorElement(options));
  return { ...view, appendImages: options.appendImages ?? vi.fn() };
};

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
    seedGlobalDraft();
    const { appendImages } = renderEditor();

    const uploaded = [{ id: 'media-a', name: 'a.png' }];
    act(() => {
      h.uploaderOptions!.onUploadSuccess(uploaded);
    });

    expect(useLaunchStore.getState().global[0].media).toEqual(uploaded);
    expect(appendImages).not.toHaveBeenCalled();
    expect(h.toaster.show).not.toHaveBeenCalled();
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('attaches a completed upload after a rejected validation releases the freeze', () => {
    seedGlobalDraft();
    renderEditor();
    useLaunchStore.getState().setSubmissionPending(true);
    // A pre-send validation rejection clears the freeze (KAN-2382).
    useLaunchStore.getState().setSubmissionPending(false);

    const uploaded = [{ id: 'media-a', name: 'a.png' }];
    act(() => {
      h.uploaderOptions!.onUploadSuccess(uploaded);
    });

    expect(useLaunchStore.getState().global[0].media).toEqual(uploaded);
    expect(h.toaster.show).not.toHaveBeenCalled();
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('surfaces a completed upload as saved to Files once the payload is frozen', async () => {
    seedGlobalDraft();
    renderEditor();
    useLaunchStore.getState().setSubmissionPending(true);

    const uploaded = [{ id: 'media-a', name: 'a.png' }];
    act(() => {
      h.uploaderOptions!.onUploadSuccess(uploaded);
    });

    expect(useLaunchStore.getState().global[0].media).toEqual([]);
    expect(h.toaster.show).toHaveBeenCalledWith(
      expect.stringContaining('could not be attached to your post'),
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
  });

  it('does not announce an unsaved batch after the payload is frozen', () => {
    seedGlobalDraft();
    renderEditor();
    useLaunchStore.getState().setSubmissionPending(true);

    act(() => {
      h.uploaderOptions!.onUploadSuccess([{ message: 'Payment required' }]);
    });

    expect(h.toaster.show).not.toHaveBeenCalled();
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('attaches to a surviving draft when the editor remounts mid-upload', () => {
    seedGlobalDraft();
    const base = editorElement();
    const { rerender } = render(base);
    const firstUploader = h.uploaderOptions!;

    // Reorder/delete increment the wrapper's mount key while the post remains.
    rerender(React.cloneElement(base, { key: 'remounted' }));

    const uploaded = [{ id: 'media-a', name: 'a.png' }];
    act(() => {
      firstUploader.onUploadSuccess(uploaded);
    });

    expect(useLaunchStore.getState().global[0].media).toEqual(uploaded);
    expect(h.toaster.show).not.toHaveBeenCalled();
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('attaches to a surviving per-network draft when the editor remounts', () => {
    useLaunchStore.setState({
      current: 'integration-1',
      global: [],
      internal: [
        {
          integration: { id: 'integration-1' } as any,
          integrationValue: [{ id: 'post-1', key: 'post-1', content: '', delay: 0, media: [] }],
        },
      ],
    });
    const base = editorElement({ draftIntegrationId: 'integration-1' });
    const { rerender } = render(base);
    const firstUploader = h.uploaderOptions!;

    rerender(React.cloneElement(base, { key: 'remounted' }));

    const uploaded = [{ id: 'media-a', name: 'a.png' }];
    act(() => {
      firstUploader.onUploadSuccess(uploaded);
    });

    expect(
      useLaunchStore.getState().internal[0].integrationValue[0].media
    ).toEqual(uploaded);
    expect(h.toaster.show).not.toHaveBeenCalled();
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('shows a Files notice and records a persistent in-app notification after unmount', async () => {
    const { unmount, appendImages } = renderEditor();

    unmount();
    act(() => {
      h.uploaderOptions!.onUploadSuccess([
        { id: 'media-a', name: 'a.png' },
        { id: 'media-b', name: 'b.png' },
      ]);
    });

    expect(appendImages).not.toHaveBeenCalled();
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

  it('records a persistent in-app notification when the uploader forwards late-saved rows after unmount', async () => {
    renderEditor();

    act(() => {
      h.uploaderOptions!.onLateSavedMedia!([
        { id: 'media-a', name: 'a.png' },
        { id: 'media-b', name: 'b.png' },
      ]);
    });

    // The uploader already showed the sticky Files toast with the destination;
    // the editor callback owns the durable notification row only.
    expect(h.toaster.show).not.toHaveBeenCalled();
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

  it('records every id for a late-saved batch larger than 50 files in one notice', async () => {
    const { unmount } = renderEditor();
    unmount();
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
    const { unmount, appendImages } = renderEditor();

    unmount();
    act(() => {
      h.uploaderOptions!.onUploadSuccess([{ message: 'Payment required' }]);
    });

    expect(appendImages).not.toHaveBeenCalled();
    expect(h.toaster.show).toHaveBeenCalledWith(
      expect.stringContaining('post this upload belonged to was removed'),
      'warning'
    );
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('still shows the toast when the persistent-notice request fails', async () => {
    h.fetch.mockRejectedValueOnce(new Error('offline'));
    const { unmount } = renderEditor();

    unmount();
    act(() => {
      h.uploaderOptions!.onUploadSuccess([{ id: 'media-a', name: 'a.png' }]);
    });

    expect(h.toaster.show).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(h.fetch).toHaveBeenCalledTimes(1));
  });
});
