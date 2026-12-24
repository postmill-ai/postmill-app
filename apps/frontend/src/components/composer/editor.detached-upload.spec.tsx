import React from 'react';
import { act, cleanup, render } from '@testing-library/react';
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
    },
    toaster: { show: vi.fn() },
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
  getFiles: (): never[] => [],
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
  useFetch: () => vi.fn(),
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

const saved = [
  { id: 'media-a', path: '/media-a.png' },
  { id: 'media-b', path: '/media-b.png' },
];

const renderEditor = (appendImages = vi.fn(() => true)) =>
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

beforeEach(() => {
  h.uploaderOptions = null;
  h.toaster.show.mockClear();
  fakeUppy.clear.mockClear();
  useLaunchStore.getState().reset();
});

afterEach(() => {
  cleanup();
  useLaunchStore.getState().reset();
});

describe('composer upload completion delivery', () => {
  it('attaches a batch while the editor is mounted and shows no notice', () => {
    const appendImages = vi.fn(() => true);
    renderEditor(appendImages);

    act(() => {
      h.uploaderOptions!.onUploadSuccess(saved);
    });

    expect(appendImages).toHaveBeenCalledWith(saved);
    expect(h.toaster.show).not.toHaveBeenCalled();
  });

  it('does not append to a dead draft and shows a persistent Files notice after unmount', () => {
    const appendImages = vi.fn(() => true);
    const { unmount } = renderEditor(appendImages);

    unmount();
    act(() => {
      h.uploaderOptions!.onUploadSuccess(saved);
    });

    expect(appendImages).not.toHaveBeenCalled();
    expect(h.toaster.show).toHaveBeenCalledTimes(1);
    const [text, type, href, hrefLabel, sticky] =
      h.toaster.show.mock.calls[0];
    expect(text).toContain('Saved to Files');
    expect(type).toBe('warning');
    expect(href).toBe('/files');
    expect(hrefLabel).toBe('Open in Files');
    // Persistent: a 4.2s toast would be gone before the user returns.
    expect(sticky).toBe(true);
  });

  it('shows the notice when the mounted append silently failed (reset store)', () => {
    // The composer reset `global` to [], so the store append maps over nothing
    // and returns false. Before the fix this looked like a successful hand-off
    // and produced no notice at all.
    const appendImages = vi.fn(() => false);
    renderEditor(appendImages);

    act(() => {
      h.uploaderOptions!.onUploadSuccess(saved);
    });

    expect(appendImages).toHaveBeenCalledWith(saved);
    expect(h.toaster.show).toHaveBeenCalledTimes(1);
    expect(h.toaster.show.mock.calls[0][4]).toBe(true);
  });

  it('does not announce a response that carried no saved file row', () => {
    const { unmount } = renderEditor();

    unmount();
    act(() => {
      h.uploaderOptions!.onUploadSuccess([{ message: 'Payment required' }]);
    });

    expect(h.toaster.show).not.toHaveBeenCalled();
  });

  it('counts only rows with a saved file id', () => {
    const { unmount } = renderEditor();

    unmount();
    act(() => {
      h.uploaderOptions!.onUploadSuccess([
        { id: 'media-a', path: '/media-a.png' },
        { message: 'Payment required' },
      ]);
    });

    expect(h.toaster.show).toHaveBeenCalledTimes(1);
    expect(h.toaster.show.mock.calls[0][0]).toContain('Uploaded');
  });
});
