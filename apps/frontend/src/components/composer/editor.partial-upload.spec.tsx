import React from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  uploaderOptions: null as null | {
    onUploadSuccess: (result: any[]) => void;
  },
  queue: new Set<string>(),
  editor: {
    commands: { focus: () => undefined, insertContent: () => undefined },
    isFocused: false,
    getHTML: () => '',
    setEditable: () => undefined,
    on: () => undefined,
    off: () => undefined,
  },
}));

const fakeUppy = {
  addFile: vi.fn(),
  getFiles: () => [...h.queue].map((id) => ({ id })),
  clear: vi.fn(() => {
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
// The store seeds its default date at module load. Keep that independent of
// the runtime's localStorage implementation (newer Node versions expose a
// bare global that is undefined unless Web Storage is enabled).
vi.mock('@postmill-ai/frontend/components/layout/set.timezone', async () => {
  const dayjs = (await import('dayjs')).default;
  return {
    newDayjs: () => dayjs(),
    getTimezone: () => 'UTC',
    getTimezoneAbbr: () => 'UTC',
  };
});
vi.mock(
  '@postmill-ai/frontend/components/composer/ghost-completion/use-ghost-completion',
  () => ({ useGhostCompletion: (): undefined => undefined })
);
vi.mock(
  '@postmill-ai/frontend/components/composer/ghost-completion/ghost-completion.extension',
  () => ({ GhostCompletion: {} })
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
  fakeUppy.clear.mockClear();
});

afterEach(() => {
  cleanup();
});

describe('composer upload completion', () => {
  it('delivers the completed batch without clearing the uploader queue', () => {
    const { appendImages } = renderEditor();

    const uploaded = [{ id: 'media-a', name: 'a.png' }];
    h.uploaderOptions!.onUploadSuccess(uploaded);

    expect(appendImages).toHaveBeenCalledWith(uploaded);
    expect(fakeUppy.clear).not.toHaveBeenCalled();
    expect([...h.queue]).toEqual(['batch-a', 'batch-b']);
  });

  it('keeps the batch when a file fails so completion can report it', () => {
    renderEditor();

    // The uploader only clears the batch for a run-level error while this is
    // false. A per-file failure must leave the saved siblings in place.
    expect((h.uploaderOptions as any).preserveFilesOnError).toBe(true);
    expect((h.uploaderOptions as any).notifySavedFilesOnPartialFailure).toBe(
      true
    );
    // The composer hides retry/cancel, so the uploader must drop a failed file
    // rather than let Uppy retry it silently on the next add.
    expect((h.uploaderOptions as any).removeFailedFilesOnComplete).toBe(true);
  });
});
