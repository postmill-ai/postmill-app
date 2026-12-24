import React from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The composer hands each completed upload batch to `appendImages`. It must not
// touch the rest of the Uppy queue: a second batch can still be queued or
// uploading when the first one succeeds. Clearing the instance then removes the
// second batch from Uppy's state, so its own completion is never delivered and
// the files it already uploaded are left behind in Files with no notice.
vi.hoisted(() => {
  // Node 26 defines a `localStorage` global that is unavailable unless the
  // process is started with `--localstorage-file`; it shadows jsdom's. The
  // composer store reads the timezone on import, so provide a real store.
  if (typeof (globalThis as any).localStorage === 'undefined') {
    const values = new Map<string, string>();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, String(value)),
        removeItem: (key: string) => values.delete(key),
        clear: () => values.clear(),
        key: (index: number) => [...values.keys()][index] ?? null,
        get length() {
          return values.size;
        },
      },
    });
  }
});

const h = vi.hoisted(() => ({
  uploaderOptions: null as null | {
    onUploadSuccess: (result: unknown[]) => void;
  },
  queue: new Set<string>(),
  uploading: false,
  editor: {
    commands: { focus: () => undefined, insertContent: () => undefined },
    isFocused: false,
    getHTML: () => '',
    setEditable: () => undefined,
  },
}));

const fakeUppy = {
  addFile: vi.fn(),
  getFiles: () => [...h.queue].map((id) => ({ id })),
  clear: vi.fn(() => {
    // Mirrors @uppy/core: with Transloadit installed `individualCancellation`
    // is false, so clearing while any upload is in flight throws.
    if (h.uploading) {
      throw new Error(
        'The installed uploader plugin does not allow removing files during an upload.'
      );
    }
    h.queue.clear();
  }),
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
  useT: () => (_key: string, fallback?: string) => fallback || _key,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));
vi.mock('@postmill-ai/frontend/components/composer/ghost-completion/use-ghost-completion', () => ({
  useGhostCompletion: (): undefined => undefined,
}));
vi.mock('@postmill-ai/frontend/components/composer/ghost-completion/ghost-completion.extension', () => ({
  GhostCompletion: {},
}));
vi.mock('@postmill-ai/frontend/components/layout/use-ai-active', () => ({
  useAiActive: () => false,
}));
vi.mock('@postmill-ai/frontend/components/launches/copilot-bridges', () => ({
  EditorCopilotBridge: (): null => null,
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
vi.mock('@postmill-ai/frontend/components/composer/delay.component', () => ({
  DelayComponent: (): null => null,
}));

import { Editor } from './editor';

const renderEditor = (appendImages = vi.fn()) => {
  render(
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
  return { appendImages };
};

beforeEach(() => {
  h.uploaderOptions = null;
  h.queue = new Set(['batch-a', 'batch-b']);
  h.uploading = false;
  fakeUppy.clear.mockClear();
  fakeUppy.addFile.mockClear();
});

afterEach(() => {
  cleanup();
});

describe('composer upload completion with a second batch in flight', () => {
  it('delivers the completed batch without clearing the queued batch', () => {
    const { appendImages } = renderEditor();

    const uploaded = [{ id: 'media-a', name: 'a.png' }];
    h.uploaderOptions!.onUploadSuccess(uploaded);

    expect(appendImages).toHaveBeenCalledWith(uploaded);
    expect(fakeUppy.clear).not.toHaveBeenCalled();
    expect([...h.queue]).toEqual(['batch-a', 'batch-b']);
  });

  it('does not throw while the second batch is still uploading', () => {
    const { appendImages } = renderEditor();
    h.uploading = true;

    const uploaded = [{ id: 'media-a', name: 'a.png' }];
    expect(() => h.uploaderOptions!.onUploadSuccess(uploaded)).not.toThrow();
    expect(appendImages).toHaveBeenCalledWith(uploaded);
    expect([...h.queue]).toEqual(['batch-a', 'batch-b']);
  });

  it('keeps the queued batch when media is disabled mid-flight', () => {
    render(
      <Editor
        comments
        totalPosts={1}
        value=""
        onChange={vi.fn()}
        selectedIntegration={[]}
        dummy={false}
        chars={{}}
        disableMedia={true}
      />
    );
    h.uploading = true;

    expect(() =>
      h.uploaderOptions!.onUploadSuccess([{ id: 'media-a', name: 'a.png' }])
    ).not.toThrow();
    expect(fakeUppy.clear).not.toHaveBeenCalled();
    expect([...h.queue]).toEqual(['batch-a', 'batch-b']);
  });

  it('delivers the second batch when it completes after the first', () => {
    const { appendImages } = renderEditor();

    h.uploaderOptions!.onUploadSuccess([{ id: 'media-a', name: 'a.png' }]);
    h.uploaderOptions!.onUploadSuccess([{ id: 'media-b', name: 'b.png' }]);

    expect(appendImages).toHaveBeenNthCalledWith(1, [
      { id: 'media-a', name: 'a.png' },
    ]);
    expect(appendImages).toHaveBeenNthCalledWith(2, [
      { id: 'media-b', name: 'b.png' },
    ]);
    expect(fakeUppy.clear).not.toHaveBeenCalled();
  });
});
