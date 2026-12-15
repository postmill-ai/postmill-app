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
    deleteDialog: vi.fn(),
    uploaderOptions: [] as {
      onUploadSuccess: (result: any[]) => void;
      onLateUpload?: (result: any[]) => void;
    }[],
    toaster: {
      show: vi.fn(),
      showPersistent: vi.fn(),
    },
    queue: new Set<string>(),
  };
});

const deleteDialogMock = h.deleteDialog;

const fakeUppy = {
  addFile: vi.fn(),
  getFiles: () => [...h.queue].map((id) => ({ id })),
  clear: vi.fn(),
};

import { Editor, EditorWrapper, replacePostContents } from './editor';
import { PostComment } from './providers/post-comment.enum';
import { useLaunchStore } from './store';

vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  // `vi.mock` factories are hoisted above top-level declarations, so reference
  // the `vi.hoisted` object directly instead of the `deleteDialogMock` alias.
  deleteDialog: h.deleteDialog,
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () =>
    (
      key: string,
      fallback?: string,
      params?: {
        text?: string;
        interpolation?: { escapeValue?: boolean };
        [name: string]: unknown;
      }
    ) => {
      let text = fallback || key;
      const escape = params?.interpolation?.escapeValue !== false;
      for (const [name, value] of Object.entries(params || {})) {
        if (name === 'interpolation') continue;
        let replacement = String(value);
        if (name === 'text' && escape) {
          replacement = replacement.replace(
            /[&<>"']/g,
            (char) =>
              ({
                '&': '&amp;',
                '<': '&lt;',
                '>': '&gt;',
                '"': '&quot;',
                "'": '&#39;',
              })[char]!
          );
        }
        text = text.replaceAll(`{{${name}}}`, replacement);
      }
      return text;
    },
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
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
    h.uploaderOptions.push(options);
    return fakeUppy;
  },
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => h.toaster,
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

const latestUploader = () => h.uploaderOptions[h.uploaderOptions.length - 1];

beforeEach(() => {
  h.uploaderOptions = [];
  h.queue = new Set(['batch-a', 'batch-b']);
  h.toaster.show.mockClear();
  h.toaster.showPersistent.mockClear();
  fakeUppy.clear.mockClear();
});

const dribbble = {
  id: 'dribbble-1',
  identifier: 'dribbble',
  providerName: 'Dribbble',
  name: 'Design account',
  picture: '/account.png',
  editor: 'normal',
} as any;

describe('EditorWrapper inherited channel content', () => {
  beforeEach(() => {
    useLaunchStore.getState().reset();
    useLaunchStore.getState().setAllIntegrations([dribbble]);
    useLaunchStore.getState().addOrRemoveSelectedIntegration(dribbble, {});
    useLaunchStore.getState().setGlobalValue([
      { id: 'post-1', key: 'post-1-key', content: '<p>Shared text</p>', delay: 0, media: [] },
    ]);
    useLaunchStore.getState().setCurrent(dribbble.id);
    useLaunchStore.getState().setEditor('normal');
  });

  afterEach(() => {
    cleanup();
    useLaunchStore.getState().reset();
  });

  it('keeps the editor column shrinkable inside the fixed composer viewport', () => {
    const { container } = render(<EditorWrapper totalPosts={1} value="" />);
    const editorColumn = Array.from(container.querySelectorAll('div')).find(
      (element) =>
        element.className.includes('relative flex-col gap-[20px]') &&
        element.className.includes('flex-1')
    );

    expect(editorColumn?.className).toContain('min-h-0');
  });

  it('keeps shared text visible and read-only until Customize forks it', async () => {
    render(<EditorWrapper totalPosts={1} value="" />);

    expect(await screen.findByText('Shared text')).toBeTruthy();
    expect(
      screen.getByText('Using the same text as All channels')
    ).toBeTruthy();
    const editor = document.querySelector('.ProseMirror');
    expect(editor?.getAttribute('contenteditable')).toBe('false');
    expect(
      screen.queryByText('Click this button to exit global editing and customize the post for this channel')
    ).toBeNull();

    fireEvent.click(
      screen.getByRole('button', { name: 'Customize for Dribbble' })
    );
    expect(useLaunchStore.getState().internal[0].integrationValue).toEqual(
      useLaunchStore.getState().global
    );
    expect(
      screen.queryByText('Using the same text as All channels')
    ).toBeNull();
    await waitFor(() =>
      expect(
        document.querySelector('.ProseMirror')?.getAttribute('contenteditable')
      ).toBe('true')
    );
  });

  it('retains the separate create-set lock', async () => {
    useLaunchStore.getState().setIsCreateSet(true);
    render(<EditorWrapper totalPosts={1} value="" />);

    expect(
      await screen.findByText("You can't edit networks when creating a set")
    ).toBeTruthy();
    expect(
      screen.queryByRole('button', { name: 'Customize for Dribbble' })
    ).toBeNull();
  });
});

const channel = {
  id: 'channel-1',
  identifier: 'facebook',
  name: 'Test channel',
  additionalSettings: '[]',
  editor: 'normal',
} as any;

const values = [
  { id: 'main', content: '<p>Main post</p>', delay: 0, media: [] },
  {
    id: 'follow-up',
    content: '<p>Follow-up text</p>',
    delay: 0,
    media: [],
  },
  { id: 'other', content: '<p>Other row</p>', delay: 0, media: [] },
];

const currentValues = () => {
  const state = useLaunchStore.getState();
  return state.current === 'global'
    ? state.global
    : state.internal[0].integrationValue;
};

const renderEditor = (
  postComment: PostComment,
  followUpContent = '<p>Follow-up text</p>'
) => {
  const state = useLaunchStore.getState();
  const nextValues = values.map((item, index) =>
    index === 1 ? { ...item, content: followUpContent } : item
  );
  state.reset();
  useLaunchStore.setState({
    comments: true,
    current: postComment === PostComment.ALL ? 'global' : channel.id,
    editor: 'normal',
    global: postComment === PostComment.ALL ? nextValues : [],
    integrations: [channel],
    internal:
      postComment === PostComment.ALL
        ? []
        : [{ integration: channel, integrationValue: nextValues }],
    loaded: true,
    postComment,
    selectedIntegrations: [{ integration: channel, settings: {} }],
  });

  return render(<EditorWrapper totalPosts={nextValues.length} value="" />);
};

const followUpTrash = (tooltip: string) => {
  const icon = document.querySelector(`[data-tooltip-content="${tooltip}"]`);
  expect(icon).not.toBeNull();
  return icon!;
};

describe('EditorWrapper follow-up deletion', () => {
  beforeEach(() => {
    deleteDialogMock.mockReset();
    deleteDialogMock.mockResolvedValue(false);
  });

  afterEach(() => {
    cleanup();
    useLaunchStore.getState().reset();
  });

  it.each([
    {
      postComment: PostComment.COMMENT,
      title: 'Delete this comment?',
      action: 'Delete comment',
    },
    {
      postComment: PostComment.POST,
      title: 'Delete this post from the thread?',
      action: 'Delete post from thread',
    },
    {
      postComment: PostComment.ALL,
      title: 'Delete this comment or post?',
      action: 'Delete comment or post',
    },
  ])(
    'uses $title for the selected follow-up and cancellation preserves every row',
    async ({ postComment, title, action }) => {
      renderEditor(postComment);

      fireEvent.click(followUpTrash(action));

      await waitFor(() => {
        expect(deleteDialogMock).toHaveBeenCalledWith(
          '"Follow-up text"\n\nThe main post stays.',
          action,
          title,
          'Cancel',
        );
      });
      expect(currentValues().map((item) => item.content)).toEqual(
        values.map((item) => item.content),
      );
    },
  );

  it('renders apostrophes and ampersands without HTML entities', async () => {
    renderEditor(
      PostComment.COMMENT,
      "<p>Don't miss it & more</p>"
    );

    fireEvent.click(followUpTrash('Delete comment'));

    await waitFor(() => {
      expect(deleteDialogMock).toHaveBeenCalledWith(
        '"Don\'t miss it & more"\n\nThe main post stays.',
        'Delete comment',
        'Delete this comment?',
        'Cancel'
      );
    });
  });

  it('omits the quote for an empty follow-up', async () => {
    renderEditor(PostComment.COMMENT, '<p>   </p>');

    fireEvent.click(followUpTrash('Delete comment'));

    await waitFor(() => {
      expect(deleteDialogMock).toHaveBeenCalledWith(
        'The main post stays.',
        'Delete comment',
        'Delete this comment?',
        'Cancel'
      );
    });
  });

  it('truncates long follow-up quotes with an ellipsis', async () => {
    renderEditor(PostComment.COMMENT, `<p>${'a'.repeat(200)}</p>`);

    fireEvent.click(followUpTrash('Delete comment'));

    await waitFor(() => {
      expect(deleteDialogMock).toHaveBeenCalledWith(
        `"${'a'.repeat(160)}…"\n\nThe main post stays.`,
        'Delete comment',
        'Delete this comment?',
        'Cancel'
      );
    });
  });

  it('keeps an emoji whole when truncating a long follow-up quote', async () => {
    renderEditor(
      PostComment.COMMENT,
      `<p>${'a'.repeat(159)}😀 more text</p>`
    );

    fireEvent.click(followUpTrash('Delete comment'));

    await waitFor(() => {
      expect(deleteDialogMock).toHaveBeenCalledWith(
        `"${'a'.repeat(159)}😀…"\n\nThe main post stays.`,
        'Delete comment',
        'Delete this comment?',
        'Cancel'
      );
    });
  });

  it('keeps the existing main-post dialog and tooltip', async () => {
    renderEditor(PostComment.COMMENT);

    fireEvent.click(followUpTrash('Delete Post'));

    await waitFor(() => {
      expect(deleteDialogMock).toHaveBeenCalledWith(
        'Are you sure you want to delete this post?',
        'Yes, delete it!',
        undefined,
        undefined,
      );
    });
    expect(currentValues()).toHaveLength(3);
  });

  it('confirms deletion of only the selected follow-up', async () => {
    deleteDialogMock.mockResolvedValue(true);
    renderEditor(PostComment.COMMENT);

    fireEvent.click(followUpTrash('Delete comment'));

    await waitFor(() => {
      expect(currentValues().map((item) => item.content)).toEqual([
        '<p>Main post</p>',
        '<p>Other row</p>',
      ]);
    });
  });
});

const tiktokChannel = {
  id: 'channel-2',
  identifier: 'tiktok',
  name: 'TikTok channel',
  additionalSettings: '[]',
  editor: 'normal',
} as any;

describe('EditorWrapper scheduled comment support note', () => {
  afterEach(() => {
    cleanup();
    useLaunchStore.getState().reset();
  });

  const renderAllMode = (integrations: any[]) => {
    useLaunchStore.getState().reset();
    useLaunchStore.setState({
      comments: true,
      current: 'global',
      editor: 'normal',
      global: values.map((item) => ({ ...item })),
      integrations,
      internal: [],
      loaded: true,
      postComment: PostComment.ALL,
      selectedIntegrations: integrations.map((integration) => ({
        integration,
        settings: {},
      })),
    });
    return render(<EditorWrapper totalPosts={values.length} value="" />);
  };

  it('names the selected platform that does not accept scheduled comments', () => {
    renderAllMode([channel, tiktokChannel]);

    expect(
      screen.getAllByText(
        'Not posted to TikTok: these platforms do not accept comments from Postmill'
      )
    ).toHaveLength(2);
  });

  it('does not show the note when every selected platform accepts comments', () => {
    renderAllMode([channel]);

    expect(
      screen.queryByText(/these platforms do not accept comments from Postmill/)
    ).toBeNull();
  });
});

describe('replacePostContents', () => {
  it('preserves persisted row identity, delays, and media while adding fresh trailing rows', () => {
    const media = [{ id: 'file-1', path: '/uploads/image.png' }];
    const result = replacePostContents(
      [
        { id: 'post-1', key: 'post-1-key', delay: 0, media, content: 'Old root' },
        { id: 'post-2', key: 'post-2-key', delay: 45, media: [], content: 'Old reply' },
      ],
      ['New root', 'New reply', 'New trailing reply']
    );

    expect(result[0]).toEqual({
      id: 'post-1',
      key: 'post-1-key',
      delay: 0,
      media,
      content: 'New root',
    });
    expect(result[1]).toEqual({
      id: 'post-2',
      key: 'post-2-key',
      delay: 45,
      media: [],
      content: 'New reply',
    });
    expect(result[2]).toMatchObject({
      delay: 0,
      media: [],
      content: 'New trailing reply',
    });
    expect(result[2].id).toBeTruthy();
    expect(result[2].key).toBeTruthy();
    expect(result[2].id).not.toBe('post-1');
    expect(result[2].id).not.toBe('post-2');
    expect(result[2].key).not.toBe('post-1-key');
    expect(result[2].key).not.toBe('post-2-key');
  });
});


const seedUploadDraft = () => {
  useLaunchStore.getState().reset();
  useLaunchStore.setState({
    comments: true,
    current: 'global',
    editor: 'normal',
    global: [
      {
        id: 'post-1',
        key: 'post-1-key',
        content: '',
        delay: 0,
        media: [],
      },
    ],
    integrations: [channel],
    internal: [],
    loaded: true,
    postComment: PostComment.ALL,
    selectedIntegrations: [{ integration: channel, settings: {} }],
    submissionPending: false,
  });
};

const renderWrapperWithUploadDraft = () => {
  seedUploadDraft();
  return render(<EditorWrapper totalPosts={1} value="" />);
};

const renderStandaloneEditor = (appendImages = vi.fn()) => {
  const view = render(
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
  return { ...view, appendImages };
};

describe('composer upload completion', () => {
  afterEach(() => {
    cleanup();
    useLaunchStore.getState().reset();
  });

  it('attaches a batch that finishes while the composer is still editable', () => {
    seedUploadDraft();
    const build = renderStandaloneEditor();
    build.appendImages.mockReturnValue(undefined);

    const uploaded = [{ id: 'media-a', name: 'a.png' }];
    latestUploader().onUploadSuccess(uploaded);

    expect(build.appendImages).toHaveBeenCalledWith(uploaded);
    expect(h.toaster.showPersistent).not.toHaveBeenCalled();
  });

  it('keeps a persistent notice when the batch finishes after the composer closes', () => {
    const { unmount } = renderWrapperWithUploadDraft();
    const inFlight = latestUploader();
    expect(inFlight).toBeTruthy();

    unmount();
    // Closing the composer resets the launch store, so the draft this uploader
    // owned no longer exists.
    useLaunchStore.getState().reset();

    const uploaded = [
      { id: 'media-a', name: 'a.png' },
      { id: 'media-b', name: 'b.png' },
    ];
    // The real uploader suppresses host success callbacks after unmount and
    // hands the already-persisted rows to the late-save hook instead.
    inFlight.onLateUpload?.(uploaded);

    expect(useLaunchStore.getState().global).toEqual([]);
    expect(h.toaster.showPersistent).toHaveBeenCalledWith(
      expect.stringContaining('2 file(s)'),
      'warning',
      '/files',
      'Open Files'
    );
  });

  it('keeps a persistent notice when the batch finishes after the payload was frozen', () => {
    renderWrapperWithUploadDraft();
    const inFlight = latestUploader();
    useLaunchStore.getState().setSubmissionPending(true);

    const uploaded = [{ id: 'media-a', name: 'a.png' }];
    inFlight.onUploadSuccess(uploaded);

    expect(useLaunchStore.getState().global[0].media).toEqual([]);
    expect(h.toaster.showPersistent).toHaveBeenCalledWith(
      expect.stringContaining('could not be attached to your post'),
      'warning',
      '/files',
      'Open Files'
    );
  });

  it('keeps a persistent notice when the target row was removed while files were saving', () => {
    const build = renderStandaloneEditor();
    build.appendImages.mockReturnValue(false);

    const uploaded = [{ id: 'media-a', name: 'a.png' }];
    latestUploader().onUploadSuccess(uploaded);

    expect(h.toaster.showPersistent).toHaveBeenCalledTimes(1);
    expect(h.toaster.show).not.toHaveBeenCalledWith(
      expect.stringContaining('upload belonged to was removed'),
      'warning'
    );
  });

  it('does not claim a file was saved when the completion carried no saved row', () => {
    const build = renderStandaloneEditor();
    build.appendImages.mockReturnValue(false);

    latestUploader().onUploadSuccess([{ message: 'Payment required' }]);

    expect(h.toaster.showPersistent).not.toHaveBeenCalled();
    expect(h.toaster.show).toHaveBeenCalledWith(
      'The post this upload belonged to was removed, so the attachment was not added to another post.',
      'warning'
    );
  });

  it('does not show a saved-to-Files notice for an unsaved batch after submit freezes', () => {
    renderWrapperWithUploadDraft();
    const inFlight = latestUploader();
    useLaunchStore.getState().setSubmissionPending(true);

    inFlight.onUploadSuccess([{ message: 'Payment required' }]);

    expect(h.toaster.showPersistent).not.toHaveBeenCalled();
  });

  // KAN-1810 — a reorder keeps the upload bound to the thread item's client
  // key rather than attaching to whichever row now occupies the old index.
  it('attaches an in-flight batch to its own row after a thread reorder', () => {
    seedUploadDraft();
    useLaunchStore.getState().setGlobalValue([
      { id: 'post-1', key: 'key-1', content: 'first', delay: 0, media: [] },
      { id: 'post-2', key: 'key-2', content: 'second', delay: 0, media: [] },
    ]);
    render(<EditorWrapper totalPosts={2} value="" />);
    const inFlight = h.uploaderOptions[0];
    expect(inFlight).toBeTruthy();

    act(() => {
      useLaunchStore.getState().changeOrderGlobal(0, 'down');
    });

    const uploaded = [{ id: 'media-a', name: 'a.png' }];
    inFlight.onUploadSuccess(uploaded);

    const rows = useLaunchStore.getState().global;
    expect(rows[0].media).toEqual([]);
    expect(rows[1].key).toBe('key-1');
    expect(rows[1].media).toEqual(uploaded);
    expect(h.toaster.showPersistent).not.toHaveBeenCalled();
  });

  // KAN-1810 review — a remount/switch can unmount the Editor while the
  // composer (and its store rows) stay alive. The batch must attach to the
  // surviving row rather than produce a false late-save notice.
  it('attaches an in-flight batch when the editor unmounts but the draft survives', () => {
    const { unmount } = renderWrapperWithUploadDraft();
    const inFlight = latestUploader();
    expect(inFlight).toBeTruthy();

    unmount();

    const uploaded = [{ id: 'media-a', name: 'a.png' }];
    inFlight.onUploadSuccess(uploaded);

    expect(useLaunchStore.getState().global[0].media).toEqual(uploaded);
    expect(h.toaster.showPersistent).not.toHaveBeenCalled();
  });

  // KAN-1810 review — switching to a per-channel editor must not misclassify
  // the in-flight global upload as a submitted/closed late save.
  it('attaches an in-flight global upload after switching to a per-channel editor', () => {
    renderWrapperWithUploadDraft();
    const inFlight = h.uploaderOptions[0];
    expect(inFlight).toBeTruthy();

    act(() => {
      useLaunchStore.getState().addRemoveInternal(channel.id);
      useLaunchStore.getState().setCurrent(channel.id);
    });
    expect(useLaunchStore.getState().current).toBe(channel.id);

    const uploaded = [{ id: 'media-a', name: 'a.png' }];
    inFlight.onUploadSuccess(uploaded);

    expect(useLaunchStore.getState().global[0].media).toEqual(uploaded);
    expect(h.toaster.showPersistent).not.toHaveBeenCalled();
  });
});
