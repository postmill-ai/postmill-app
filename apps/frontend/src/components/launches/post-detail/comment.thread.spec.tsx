import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, fireEvent, waitFor } from '@testing-library/react';

const mockFetchFn = vi.fn();
const mockToast = vi.fn();

vi.mock('swr', () => ({
  default: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetchFn,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockToast }),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback || key,
  }),
}));

vi.mock('dayjs', () => {
  const fromNow = vi.fn(() => '2 days ago');
  const instance = { fromNow, locale: vi.fn() } as any;
  instance.locale.mockReturnValue(instance);
  const dayjsMock = vi.fn(() => instance) as any;
  dayjsMock.extend = vi.fn();
  dayjsMock.locale = vi.fn();
  return { default: dayjsMock };
});

vi.mock('./comment.composer', () => ({
  CommentComposer: ({ onClose, onSubmitted, postId, replyToCommentId, integrationName, postContent, parentCommentText }: any) => (
    <div data-testid="comment-composer" data-postid={postId} data-replyto={replyToCommentId || ''} data-integration={integrationName} data-post-content={postContent || ''} data-parent-comment={parentCommentText || ''}>
      CommentComposer
      <button data-testid="composer-close" onClick={onClose}>Close</button>
      <button data-testid="composer-submitted" onClick={onSubmitted}>Submit</button>
    </div>
  ),
}));

import useSWR from 'swr';
import { CommentThread } from './comment.thread';

const mockUseSWR = vi.mocked(useSWR);

function stubSwr(overrides: Record<string, any>) {
  mockUseSWR.mockReturnValue({
    data: undefined,
    error: undefined,
    isLoading: false,
    isValidating: false,
    mutate: vi.fn(),
    ...overrides,
  } as any);
}

function buildComment(id: string, overrides?: Record<string, any>): Record<string, any> {
  return {
    id,
    postId: 'p1',
    integrationId: 'i1',
    platformCommentId: `pc-${id}`,
    parentPlatformCommentId: null,
    authorId: `author-${id}`,
    authorName: 'John',
    authorUsername: 'john123',
    authorPicture: '/avatar.jpg',
    content: 'Great post!',
    likeCount: 5,
    replyCount: 2,
    likedByMe: false,
    isOwn: false,
    platformCreatedAt: '2024-01-01T12:00:00Z',
    ...overrides,
  };
}

// CommentItem's depth is expressed as margin-inline-start on the row two levels
// above the rendered content (content → body column → comment row).
function commentRowFor(content: string): HTMLElement {
  return screen.getByText(content).parentElement?.parentElement as HTMLElement;
}

describe('CommentThread', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends both cursor parts when loading more replies', async () => {
    stubSwr({
      data: {
        comments: [buildComment('c1')],
        nextCursor: '2024-01-01T12:00:00.000Z',
        nextCursorId: 'c1',
      },
    });
    mockFetchFn.mockResolvedValue({
      ok: true,
      json: async () => ({ comments: [] as never[], nextCursor: undefined as undefined }),
    });
    render(
      <CommentThread postId="p1" integrationId="i1" releaseId="r1" integrationName="Twitter" />
    );

    fireEvent.click(screen.getByText('Load more replies'));

    await waitFor(() => {
      expect(mockFetchFn).toHaveBeenCalledWith(
        '/posts/p1/social-comments?cursor=2024-01-01T12%3A00%3A00.000Z&cursorId=c1'
      );
    });
  });

  it('shows "Loading comments..." when loading', () => {
    stubSwr({ isLoading: true });
    render(
      <CommentThread
        postId="p1"
        integrationId="i1"
        releaseId="r1"
        integrationName="Twitter"
      />
    );
    expect(screen.getByTestId('comment-skeleton')).toBeTruthy();
  });

  it('shows "Comments aren\'t available" when notSupported flag is true', () => {
    stubSwr({ data: { comments: [], notSupported: true } });
    render(
      <CommentThread
        postId="p1"
        integrationId="i1"
        releaseId="r1"
        integrationName="Twitter"
      />
    );
    expect(
      screen.getByText("Replies aren't available for this channel yet")
    ).toBeTruthy();
  });

  it('shows "Comments aren\'t available" when error is returned', () => {
    stubSwr({ error: new Error('API error') });
    render(
      <CommentThread
        postId="p1"
        integrationId="i1"
        releaseId="r1"
        integrationName="Twitter"
      />
    );
    expect(
      screen.getByText("Replies aren't available for this channel yet")
    ).toBeTruthy();
  });

  it('shows "No replies yet" when comments array is empty', () => {
    stubSwr({ data: { comments: [] } });
    render(
      <CommentThread
        postId="p1"
        integrationId="i1"
        releaseId="r1"
        integrationName="Twitter"
      />
    );
    expect(screen.getByText('No replies yet')).toBeTruthy();
  });

  it('renders top-level comments (parentPlatformCommentId is null)', () => {
    stubSwr({
      data: {
        comments: [
          buildComment('c1', { content: 'First comment' }),
          buildComment('c2', { content: 'Second comment' }),
        ],
      },
    });
    render(
      <CommentThread
        postId="p1"
        integrationId="i1"
        releaseId="r1"
        integrationName="Twitter"
      />
    );
    expect(screen.getByText('First comment')).toBeTruthy();
    expect(screen.getByText('Second comment')).toBeTruthy();
  });

  it('renders top-level comments (parentPlatformCommentId is undefined)', () => {
    stubSwr({
      data: {
        comments: [
          buildComment('c1', { parentPlatformCommentId: undefined, content: 'Top level' }),
        ],
      },
    });
    render(
      <CommentThread
        postId="p1"
        integrationId="i1"
        releaseId="r1"
        integrationName="Twitter"
      />
    );
    expect(screen.getByText('Top level')).toBeTruthy();
  });

  it("renders a direct reply whose parent is the post's release id at top level", () => {
    stubSwr({
      data: {
        comments: [
          buildComment('c1', {
            parentPlatformCommentId: 'r1',
            platformCommentId: 'pc-c1',
            content: 'Direct reply',
          }),
          buildComment('c2', {
            parentPlatformCommentId: 'pc-c1',
            platformCommentId: 'pc-c2',
            content: 'Nested reply',
          }),
        ],
      },
    });
    render(
      <CommentThread
        postId="p1"
        integrationId="i1"
        releaseId="r1"
        integrationName="Twitter"
      />
    );
    expect(screen.getByText('Direct reply')).toBeTruthy();
    expect(screen.getByText('Nested reply')).toBeTruthy();
  });

  it('renders child comments below their parents', () => {
    stubSwr({
      data: {
        comments: [
          buildComment('parent', { platformCommentId: 'pc-parent', content: 'Parent' }),
          buildComment('child', {
            parentPlatformCommentId: 'pc-parent',
            platformCommentId: 'pc-child',
            content: 'Child reply',
          }),
        ],
      },
    });
    render(
      <CommentThread
        postId="p1"
        integrationId="i1"
        releaseId="r1"
        integrationName="Twitter"
      />
    );
    expect(screen.getByText('Parent')).toBeTruthy();
    expect(screen.getByText('Child reply')).toBeTruthy();
  });

  it('renders direct comments whose parent is the post anchor', () => {
    stubSwr({
      data: {
        comments: [
          buildComment('c1', {
            parentPlatformCommentId: 'pc-post',
            platformCommentId: 'pc-c1',
            content: 'Comment anchored to the post',
          }),
        ],
      },
    });
    render(
      <CommentThread
        postId="p1"
        integrationId="i1"
        releaseId="pc-post"
        integrationName="Telegram"
      />
    );
    // The post itself is not a comment row, so this row must be re-rooted.
    expect(screen.getByText('Comment anchored to the post')).toBeTruthy();
    expect(commentRowFor('Comment anchored to the post').style.marginInlineStart).toBe('');
  });

  it('renders replies whose parent is not in the loaded page', () => {
    stubSwr({
      data: {
        comments: [
          buildComment('child', {
            parentPlatformCommentId: 'pc-parent-on-another-page',
            platformCommentId: 'pc-child',
            content: 'Reply without its parent',
          }),
          buildComment('top', { content: 'Unrelated top-level comment' }),
        ],
      },
    });
    render(
      <CommentThread
        postId="p1"
        integrationId="i1"
        releaseId="r1"
        integrationName="Twitter"
      />
    );
    expect(screen.getByText('Reply without its parent')).toBeTruthy();
    expect(screen.getByText('Unrelated top-level comment')).toBeTruthy();
    expect(commentRowFor('Reply without its parent').style.marginInlineStart).toBe('');
  });

  it('keeps replies of an orphaned reply visible under it', () => {
    stubSwr({
      data: {
        comments: [
          buildComment('orphan', {
            parentPlatformCommentId: 'pc-missing',
            platformCommentId: 'pc-orphan',
            content: 'Orphaned parent reply',
          }),
          buildComment('grandchild', {
            parentPlatformCommentId: 'pc-orphan',
            platformCommentId: 'pc-grandchild',
            content: 'Nested under the orphan',
          }),
        ],
      },
    });
    render(
      <CommentThread
        postId="p1"
        integrationId="i1"
        releaseId="r1"
        integrationName="Twitter"
      />
    );
    expect(screen.getByText('Orphaned parent reply')).toBeTruthy();
    expect(screen.getByText('Nested under the orphan')).toBeTruthy();
    expect(commentRowFor('Orphaned parent reply').style.marginInlineStart).toBe('');
    expect(commentRowFor('Nested under the orphan').style.marginInlineStart).toBe('20px');
  });

  it('nests a reply under its parent when a later page loads that parent', async () => {
    stubSwr({
      data: {
        comments: [
          buildComment('child', {
            parentPlatformCommentId: 'pc-parent',
            platformCommentId: 'pc-child',
            content: 'Reply waiting for its parent',
          }),
        ],
        nextCursor: '2024-01-01T12:00:00.000Z',
        nextCursorId: 'child',
      },
    });
    mockFetchFn.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        comments: [
          buildComment('parent', {
            platformCommentId: 'pc-parent',
            content: 'Parent from a later page',
          }),
        ],
        nextCursor: undefined as undefined,
      }),
    });
    render(
      <CommentThread
        postId="p1"
        integrationId="i1"
        releaseId="r1"
        integrationName="Twitter"
      />
    );
    expect(commentRowFor('Reply waiting for its parent').style.marginInlineStart).toBe('');

    fireEvent.click(screen.getByText('Load more replies'));

    await waitFor(() => {
      expect(screen.getByText('Parent from a later page')).toBeTruthy();
    });
    expect(screen.getByText('Reply waiting for its parent')).toBeTruthy();
    expect(commentRowFor('Reply waiting for its parent').style.marginInlineStart).toBe('20px');
  });

  it('renders author name and username for top-level comment', () => {
    stubSwr({
      data: {
        comments: [
          buildComment('c1'),
        ],
      },
    });
    render(
      <CommentThread
        postId="p1"
        integrationId="i1"
        releaseId="r1"
        integrationName="Twitter"
      />
    );
    expect(screen.getByText('John')).toBeTruthy();
    expect(screen.getByText('@john123')).toBeTruthy();
  });

  it('renders author avatar image when authorPicture is present', () => {
    stubSwr({
      data: {
        comments: [
          buildComment('c1', { authorPicture: '/pic.jpg' }),
        ],
      },
    });
    render(
      <CommentThread
        postId="p1"
        integrationId="i1"
        releaseId="r1"
        integrationName="Twitter"
      />
    );
    const img = screen.getByAltText('');
    expect(img.getAttribute('src')).toBe('/pic.jpg');
  });

  it('renders fallback avatar when authorPicture is null', () => {
    stubSwr({
      data: {
        comments: [
          buildComment('c1', { authorPicture: null }),
        ],
      },
    });
    render(
      <CommentThread
        postId="p1"
        integrationId="i1"
        releaseId="r1"
        integrationName="Twitter"
      />
    );
    expect(screen.getByText('J')).toBeTruthy();
  });

  it('hides the like button when the provider does not support likes', () => {
    stubSwr({
      data: {
        comments: [buildComment('c1')],
        canLike: false,
      },
    });
    render(
      <CommentThread
        postId="p1"
        integrationId="i1"
        releaseId="r1"
        integrationName="Dev.to"
      />
    );
    expect(screen.queryByLabelText('Like')).toBeNull();
  });

  it('hides the reply action when the provider does not support replies', () => {
    stubSwr({
      data: {
        comments: [buildComment('c1')],
        canReply: false,
      },
    });
    render(
      <CommentThread
        postId="p1"
        integrationId="i1"
        releaseId="r1"
        integrationName="Dev.to"
      />
    );
    expect(screen.queryByLabelText('Reply')).toBeNull();
  });

  it('hides the like button when the provider capability is absent', () => {
    stubSwr({
      data: {
        comments: [buildComment('c1')],
      },
    });
    render(
      <CommentThread
        postId="p1"
        integrationId="i1"
        releaseId="r1"
        integrationName="Twitter"
      />
    );
    expect(screen.queryByLabelText('Like')).toBeNull();
  });

  it('like button triggers POST to like endpoint', async () => {
    mockFetchFn.mockResolvedValueOnce({ ok: true });
    stubSwr({
      data: {
        comments: [
          buildComment('c1', { id: 'c1', likeCount: 5, likedByMe: false }),
        ],
        canLike: true,
      },
    });
    render(
      <CommentThread
        postId="p1"
        integrationId="i1"
        releaseId="r1"
        integrationName="Twitter"
      />
    );
    screen.getByLabelText('Like').click();
    expect(mockFetchFn).toHaveBeenCalledWith(
      '/posts/p1/social-comments/c1/like',
      { method: 'POST', body: JSON.stringify({ like: true }) }
    );
  });

  it('like button sends liked=false when comment is already liked', async () => {
    mockFetchFn.mockResolvedValueOnce({ ok: true });
    stubSwr({
      data: {
        comments: [
          buildComment('c1', { id: 'c1', likedByMe: true }),
        ],
        canLike: true,
      },
    });
    render(
      <CommentThread
        postId="p1"
        integrationId="i1"
        releaseId="r1"
        integrationName="Twitter"
      />
    );
    screen.getByLabelText('Like').click();
    expect(mockFetchFn).toHaveBeenCalledWith(
      '/posts/p1/social-comments/c1/like',
      { method: 'POST', body: JSON.stringify({ like: false }) }
    );
  });

  it('shows a refusal when the server flags a legacy LinkedIn comment id', async () => {
    mockFetchFn.mockResolvedValueOnce({
      ok: false,
      json: async () => ({ code: 'legacy_linkedin_comment_id' }),
    });
    stubSwr({
      data: {
        comments: [buildComment('c1', { id: 'c1', likedByMe: false })],
        canLike: true,
      },
    });
    render(
      <CommentThread
        postId="p1"
        integrationId="i1"
        releaseId="r1"
        integrationName="Twitter"
      />
    );

    screen.getByLabelText('Like').click();

    expect((await screen.findByRole('alert')).textContent).toContain(
      "can't be liked on LinkedIn"
    );
  });

  it('keeps the localized fallback for other like failures', async () => {
    mockFetchFn.mockResolvedValueOnce({
      ok: false,
      json: async () => ({ message: 'Internal server error' }),
    });
    stubSwr({
      data: {
        comments: [buildComment('c1', { id: 'c1', likedByMe: false })],
        canLike: true,
      },
    });
    render(
      <CommentThread
        postId="p1"
        integrationId="i1"
        releaseId="r1"
        integrationName="Twitter"
      />
    );

    screen.getByLabelText('Like').click();

    expect((await screen.findByRole('alert')).textContent).toContain(
      "Couldn't update like — please try again"
    );
  });

  it('displays like count when greater than zero', () => {
    stubSwr({
      data: {
        comments: [
          buildComment('c1', { likeCount: 5 }),
        ],
        canLike: true,
      },
    });
    render(
      <CommentThread
        postId="p1"
        integrationId="i1"
        releaseId="r1"
        integrationName="Twitter"
      />
    );
    expect(screen.getByText('5')).toBeTruthy();
  });

  it('does not display like count when zero', () => {
    stubSwr({
      data: {
        comments: [
          buildComment('c1', { likeCount: 0 }),
        ],
        canLike: true,
      },
    });
    render(
      <CommentThread
        postId="p1"
        integrationId="i1"
        releaseId="r1"
        integrationName="Twitter"
      />
    );
    const likeButton = screen.getByLabelText('Like');
    expect(likeButton.textContent?.trim()).not.toContain('0');
  });

  it('reply button toggles CommentComposer visibility', async () => {
    stubSwr({
      data: {
        comments: [
          buildComment('c1'),
        ],
      },
    });
    render(
      <CommentThread
        postId="p1"
        integrationId="i1"
        releaseId="r1"
        integrationName="Twitter"
      />
    );
    expect(screen.queryByTestId('comment-composer')).toBeNull();
    await act(async () => {
      screen.getByLabelText('Reply').click();
    });
    expect(screen.getByTestId('comment-composer')).toBeTruthy();
    expect(screen.getByTestId('comment-composer').getAttribute('data-parent-comment')).toBe('Great post!');
  });

  it('reply button hides CommentComposer on second click', async () => {
    stubSwr({
      data: {
        comments: [
          buildComment('c1'),
        ],
      },
    });
    render(
      <CommentThread
        postId="p1"
        integrationId="i1"
        releaseId="r1"
        integrationName="Twitter"
      />
    );
    const replyBtn = screen.getByLabelText('Reply');
    await act(async () => {
      replyBtn.click();
    });
    expect(screen.getByTestId('comment-composer')).toBeTruthy();
    await act(async () => {
      replyBtn.click();
    });
    expect(screen.queryByTestId('comment-composer')).toBeNull();
  });

  it('passes correct props to CommentComposer when replying', async () => {
    stubSwr({
      data: {
        comments: [
          buildComment('c1'),
        ],
      },
    });
    render(
      <CommentThread
        postId="p1"
        integrationId="i1"
        releaseId="r1"
        integrationName="Twitter"
        postContent="Original post body"
      />
    );
    await act(async () => {
      screen.getByLabelText('Reply').click();
    });
    const composer = screen.getByTestId('comment-composer');
    expect(composer.getAttribute('data-postid')).toBe('p1');
    expect(composer.getAttribute('data-replyto')).toBe('c1');
    expect(composer.getAttribute('data-integration')).toBe('Twitter');
    expect(composer.getAttribute('data-post-content')).toBe('Original post body');
    expect(composer.getAttribute('data-parent-comment')).toBe('Great post!');
  });

  it('shows time ago text for comment', () => {
    stubSwr({
      data: {
        comments: [
          buildComment('c1'),
        ],
      },
    });
    render(
      <CommentThread
        postId="p1"
        integrationId="i1"
        releaseId="r1"
        integrationName="Twitter"
      />
    );
    expect(screen.getByText('2 days ago')).toBeTruthy();
  });

  it('does not render username when authorUsername is null', () => {
    stubSwr({
      data: {
        comments: [
          buildComment('c1', { authorUsername: null }),
        ],
      },
    });
    render(
      <CommentThread
        postId="p1"
        integrationId="i1"
        releaseId="r1"
        integrationName="Twitter"
      />
    );
    expect(screen.queryByText('@john123')).toBeNull();
  });

  describe('comment mutation failures', () => {
    const refused = (status: number, message: string) => ({
      ok: false,
      status,
      json: async () => ({ message }),
    });
    const httpFailures: [number, string][] = [
      [403, 'Forbidden'],
      [500, 'Internal server error'],
    ];
    const renderThread = (mutate = vi.fn()) => {
      stubSwr({
        data: {
          comments: [buildComment('c1', { status: 'needs_reply' })],
        },
        mutate,
      });
      render(
        <CommentThread
          postId="p1"
          integrationId="i1"
          releaseId="r1"
          integrationName="Twitter"
        />
      );
      return mutate;
    };
    const statusButton = () => screen.getByTitle('Needs reply');
    const openAssignInput = () => {
      fireEvent.click(screen.getByRole('button', { name: 'Assign' }));
      return screen.getByPlaceholderText('Assignee ID...') as HTMLInputElement;
    };

    it.each(httpFailures)('warns and does not revalidate when status update returns %i', async (status, message) => {
      const mutate = renderThread();
      mockFetchFn.mockResolvedValueOnce(refused(status, message));

      fireEvent.click(statusButton());

      await waitFor(() =>
        expect(mockToast).toHaveBeenCalledWith(
          "Couldn't update the comment status — please try again",
          'warning'
        )
      );
      expect(mockToast).toHaveBeenCalledTimes(1);
      expect(mockToast).not.toHaveBeenCalledWith(message, 'warning');
      expect(mutate).not.toHaveBeenCalled();
    });

    it('warns and does not revalidate when status update rejects', async () => {
      const mutate = renderThread();
      mockFetchFn.mockRejectedValueOnce(new TypeError('Failed to fetch'));

      fireEvent.click(statusButton());

      await waitFor(() =>
        expect(mockToast).toHaveBeenCalledWith(
          "Couldn't update the comment status — please try again",
          'warning'
        )
      );
      expect(mockToast).toHaveBeenCalledTimes(1);
      expect(mutate).not.toHaveBeenCalled();
    });

    it('revalidates without warning when status update succeeds', async () => {
      const mutate = renderThread();
      mockFetchFn.mockResolvedValueOnce({ ok: true });

      fireEvent.click(statusButton());

      await waitFor(() => expect(mutate).toHaveBeenCalledTimes(1));
      expect(mockFetchFn).toHaveBeenCalledWith(
        '/posts/p1/social-comments/c1/status',
        { method: 'POST', body: JSON.stringify({ status: 'handled' }) }
      );
      expect(mockToast).not.toHaveBeenCalled();
    });

    it.each(httpFailures)('keeps assignment open with its input and warns when assignment returns %i', async (status, message) => {
      const mutate = renderThread();
      mockFetchFn.mockResolvedValueOnce(refused(status, message));
      const input = openAssignInput();
      fireEvent.change(input, { target: { value: 'user-1' } });

      fireEvent.click(screen.getByRole('button', { name: 'Save' }));

      await waitFor(() =>
        expect(mockToast).toHaveBeenCalledWith(
          "Couldn't update the comment assignment — please try again",
          'warning'
        )
      );
      expect(mockToast).toHaveBeenCalledTimes(1);
      expect(mockToast).not.toHaveBeenCalledWith(message, 'warning');
      expect(mutate).not.toHaveBeenCalled();
      const stillOpen = screen.getByPlaceholderText('Assignee ID...') as HTMLInputElement;
      expect(stillOpen.value).toBe('user-1');
    });

    it('keeps assignment open with its input and warns when assignment rejects', async () => {
      const mutate = renderThread();
      mockFetchFn.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      const input = openAssignInput();
      fireEvent.change(input, { target: { value: 'user-1' } });

      fireEvent.click(screen.getByRole('button', { name: 'Save' }));

      await waitFor(() =>
        expect(mockToast).toHaveBeenCalledWith(
          "Couldn't update the comment assignment — please try again",
          'warning'
        )
      );
      expect(mockToast).toHaveBeenCalledTimes(1);
      expect(mutate).not.toHaveBeenCalled();
      const stillOpen = screen.getByPlaceholderText('Assignee ID...') as HTMLInputElement;
      expect(stillOpen.value).toBe('user-1');
    });

    it('closes assignment, clears its input, and revalidates without warning when assignment succeeds', async () => {
      const mutate = renderThread();
      mockFetchFn.mockResolvedValueOnce({ ok: true });
      const input = openAssignInput();
      fireEvent.change(input, { target: { value: ' user-1 ' } });

      fireEvent.click(screen.getByRole('button', { name: 'Save' }));

      await waitFor(() => expect(mutate).toHaveBeenCalledTimes(1));
      expect(mockFetchFn).toHaveBeenCalledWith(
        '/posts/p1/social-comments/c1/assign',
        { method: 'POST', body: JSON.stringify({ assigneeId: 'user-1' }) }
      );
      expect(screen.queryByPlaceholderText('Assignee ID...')).toBeNull();
      expect(mockToast).not.toHaveBeenCalled();
    });
  });
});
