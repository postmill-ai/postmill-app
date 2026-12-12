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
import { EditorWrapper } from './editor';
import { PostComment } from './providers/post-comment.enum';
import { useLaunchStore } from './store';
import { designAttachmentKey, designSelectionKey } from './design-format-matching';
import { mergeThreadValues } from './thread-values';
import { useAiActive } from '@postmill-ai/frontend/components/layout/use-ai-active';

const { deleteDialogMock, copilotActions } = vi.hoisted(() => ({
  deleteDialogMock: vi.fn(),
  copilotActions: new Map<string, any>(),
}));

vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: deleteDialogMock,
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
  useAiActive: vi.fn(() => false),
}));
vi.mock('@copilotkit/react-core', () => ({
  useCopilotReadable: () => undefined,
  useCopilotAction: (action: any) => {
    copilotActions.set(action.name, action);
  },
}));
vi.mock(
  '@postmill-ai/frontend/components/launches/helpers/use.existing.data',
  () => ({ useExistingData: () => ({}) })
);
vi.mock('@postmill-ai/frontend/components/files/new.uploader', () => ({
  useUppyUploader: () => ({ clear: vi.fn(), addFile: vi.fn() }),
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
      { id: 'post-1', content: '<p>Shared text</p>', delay: 0, media: [] },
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

describe('mergeThreadValues', () => {
  const mint = (content: string) => ({
    id: `new-${content}`,
    content,
    delay: 0,
    media: [],
    key: `key-${content}`,
  });

  it('keeps ids and attachments when the assistant rewrites the text in place', () => {
    const previous = [
      { id: 'a', content: 'A', delay: 5, media: [{ id: 'file-a' }], key: 'key-a' },
      { id: 'b', content: 'B', delay: 0, media: [], key: 'key-b' },
    ];

    expect(mergeThreadValues(previous, ['A rewritten', 'B rewritten'], mint)).toEqual([
      {
        id: 'a',
        content: 'A rewritten',
        delay: 5,
        media: [{ id: 'file-a' }],
        key: 'key-a',
      },
      {
        id: 'b',
        content: 'B rewritten',
        delay: 0,
        media: [],
        key: 'key-b',
      },
    ]);
  });

  it('keeps ids pinned to their slots when a post is inserted', () => {
    const previous = [
      { id: 'a', content: 'A', delay: 0, media: [], key: 'key-a' },
      { id: 'c', content: 'C', delay: 0, media: [], key: 'key-c' },
    ];

    expect(
      mergeThreadValues(previous, ['X', 'A', 'C'], mint).map((value) => value.id),
    ).toEqual(['a', 'c', 'new-C']);
  });

  it('keeps ids pinned to their slots when a post is deleted', () => {
    const previous = [
      { id: 'a', content: 'A', delay: 0, media: [], key: 'key-a' },
      { id: 'b', content: 'B', delay: 0, media: [], key: 'key-b' },
      { id: 'c', content: 'C', delay: 0, media: [], key: 'key-c' },
    ];

    expect(
      mergeThreadValues(previous, ['A', 'C'], mint).map((value) => value.id),
    ).toEqual(['a', 'b']);
  });

  it('keeps the root id when the assistant reorders the thread', () => {
    const previous = [
      { id: 'a', content: 'A', delay: 0, media: [], key: 'key-a' },
      { id: 'b', content: 'B', delay: 0, media: [], key: 'key-b' },
    ];

    expect(
      mergeThreadValues(previous, ['B', 'A'], mint).map((value) => value.id),
    ).toEqual(['a', 'b']);
  });

  it('mints ids for every item when there is no previous thread', () => {
    expect(
      mergeThreadValues(undefined, ['A', 'B'], mint).map((value) => value.id),
    ).toEqual(['new-A', 'new-B']);
  });
});

describe('EditorWrapper Copilot setPosts', () => {
  const channel = {
    id: 'channel-1',
    identifier: 'facebook',
    providerName: 'Facebook',
    name: 'Test channel',
    editor: 'normal',
  } as any;
  const catalog = {
    design: { id: 'design-1', name: 'Launch' },
    sourceFileId: 'file-ig',
    sourceOutputId: 'ig',
    formats: [
      {
        outputId: 'ig',
        formatId: 'ig-portrait',
        name: 'IG',
        width: 1080,
        height: 1350,
        provider: 'facebook',
        category: 'social',
        file: { id: 'file-ig', path: '/ig.png' },
      },
      {
        outputId: 'fb',
        formatId: 'fb-post',
        name: 'Facebook',
        width: 1200,
        height: 630,
        provider: 'facebook',
        category: 'social',
        file: { id: 'file-fb', path: '/fb.png' },
      },
    ],
  } as any;
  const attachmentKey = designAttachmentKey('value-1', 'file-ig');

  beforeEach(() => {
    useLaunchStore.getState().reset();
    useLaunchStore.getState().setAllIntegrations([channel]);
    useLaunchStore.getState().addOrRemoveSelectedIntegration(channel, {});
    useLaunchStore.getState().setGlobalValue([
      {
        id: 'value-1',
        content: '<p>First</p>',
        delay: 5,
        media: [{ id: 'file-ig', path: '/ig.png' }],
      },
      { id: 'value-2', content: '<p>Second</p>', delay: 0, media: [] },
    ]);
    useLaunchStore.getState().setDesignAttachment(attachmentKey, catalog);
    useLaunchStore
      .getState()
      .setDesignManualSelection(attachmentKey, channel.id, 'fb');
    useLaunchStore.getState().setCurrent('global');
    useLaunchStore.getState().setEditor('normal');
    vi.mocked(useAiActive).mockReturnValue(true);
  });

  afterEach(() => {
    cleanup();
    useLaunchStore.getState().reset();
    copilotActions.clear();
    vi.mocked(useAiActive).mockReturnValue(false);
  });

  const runSetPosts = async (content: string[]) => {
    render(<EditorWrapper totalPosts={content.length} value="" />);
    const action = copilotActions.get('setPosts');
    expect(action).toBeTruthy();
    await act(async () => {
      await action.handler({ content });
    });
  };

  it('keeps the manual Designer choice and existing item ids', async () => {
    await runSetPosts(['<p>Rewritten first</p>', '<p>Rewritten second</p>']);

    const state = useLaunchStore.getState();
    expect(state.global.map((value) => value.id)).toEqual([
      'value-1',
      'value-2',
    ]);
    expect(state.global.map((value) => value.content)).toEqual([
      '<p>Rewritten first</p>',
      '<p>Rewritten second</p>',
    ]);
    expect(state.global[0].media).toEqual([{ id: 'file-ig', path: '/ig.png' }]);
    expect(state.global[0].delay).toBe(5);
    expect(state.designAttachments[attachmentKey]).toBe(catalog);
    expect(
      state.designManualSelections[
        designSelectionKey(attachmentKey, channel.id)
      ],
    ).toBe('fb');
  });

  it('mints an id only for a newly added post', async () => {
    await runSetPosts([
      '<p>Rewritten first</p>',
      '<p>Rewritten second</p>',
      '<p>New follow-up</p>',
    ]);

    const global = useLaunchStore.getState().global;
    expect(global[0].id).toBe('value-1');
    expect(global[1].id).toBe('value-2');
    expect(global[2].id).not.toBe('value-1');
    expect(global[2].id).not.toBe('value-2');
    expect(global[2].content).toBe('<p>New follow-up</p>');
  });
});
