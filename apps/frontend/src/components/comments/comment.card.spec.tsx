import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import dayjs from 'dayjs';
import 'dayjs/locale/de';
import i18next from 'i18next';
import { CommentCard, InboxComment } from './comment.card';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  toast: vi.fn(),
}));

const openModalMock = vi.fn();

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mocks.toast }),
}));

vi.mock('@postmill-ai/frontend/components/shared/provider-icon', () => ({
  default: ({ name }: { name: string }) => <span data-testid="provider-icon">{name}</span>,
}));

vi.mock('@postmill-ai/frontend/components/launches/post-detail/comment.composer', () => ({
  CommentComposer: ({ postContent, parentCommentText }: { postContent?: string; parentCommentText?: string }) => (
    <div
      data-testid="comment-composer"
      data-post-content={postContent}
      data-parent-comment={parentCommentText}
    />
  ),
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: openModalMock }),
}));
vi.mock('@postmill-ai/frontend/components/settings/brand/use-brands', () => ({
  useBrands: () => ({
    data: [{ id: 'brand-1', name: 'Sunny', timezone: 'America/New_York' }],
  }),
}));
vi.mock('@postmill-ai/frontend/components/launches/post-detail/post.detail.modal', () => ({
  PostDetailModal: () => null,
}));

describe('CommentCard', () => {
  const baseComment: InboxComment = {
    id: 'c1',
    content: 'Great post!',
    authorName: 'Alice',
    authorUsername: 'alice',
    authorPicture: null,
    platformCreatedAt: new Date().toISOString(),
    status: 'needs_reply',
    isOwn: false,
    likeCount: 0,
    likedByMe: false,
    canLike: true,
    assigneeId: null,
    post: {
      id: 'p1',
      content: 'Original post',
      brandId: 'brand-1',
      integration: {
        name: 'Mastodon',
        providerIdentifier: 'mastodon',
      },
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.fetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
  });

  it('passes the post brand zone to post detail opened through the modal manager', async () => {
    render(<CommentCard comment={baseComment} onChanged={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'View Post' }));

    await waitFor(() => expect(openModalMock).toHaveBeenCalledOnce());
    expect(openModalMock.mock.calls[0][0].children.props).toMatchObject({
      postId: 'p1',
      timezone: 'America/New_York',
    });
  });

  it('passes distinct post and comment context to the reply composer', () => {
    render(<CommentCard comment={baseComment} onChanged={vi.fn()} enableReply />);

    fireEvent.click(screen.getByText('Reply'));

    expect(screen.getByTestId('comment-composer').getAttribute('data-post-content')).toBe('Original post');
    expect(screen.getByTestId('comment-composer').getAttribute('data-parent-comment')).toBe('Great post!');
  });

  it('hides Mark handled when update actions are disabled', () => {
    render(
      <CommentCard
        comment={baseComment}
        onChanged={vi.fn()}
        enableMarkHandled={false}
      />
    );

    expect(screen.queryByRole('button', { name: 'Mark handled' })).toBeNull();
  });

  it('renders sentiment and priority badges when present', () => {
    const comment: InboxComment = {
      ...baseComment,
      sentiment: 'positive',
      priority: 'low',
      sentimentConfidence: 0.92,
    };

    render(<CommentCard comment={comment} onChanged={vi.fn()} />);

    expect(screen.getByText(/positive/i)).toBeTruthy();
    expect(screen.getByText(/low/i)).toBeTruthy();
  });

  it('does not render badges when sentiment/priority are null', () => {
    render(<CommentCard comment={baseComment} onChanged={vi.fn()} />);

    expect(screen.queryByText(/positive/i)).toBeNull();
    expect(screen.queryByText(/negative/i)).toBeNull();
    expect(screen.queryByText(/high/i)).toBeNull();
    expect(screen.queryByText(/low/i)).toBeNull();
  });

  it('uses the translated teammate fallback instead of handler email', () => {
    const comment: InboxComment = {
      ...baseComment,
      status: 'handled',
      handledAt: new Date().toISOString(),
      handledBy: {
        id: 'u2',
        email: 'private@example.com',
        profile: { name: null },
      },
    };

    render(<CommentCard comment={comment} onChanged={vi.fn()} />);

    expect(screen.getByText(/Handled by a teammate/)).toBeTruthy();
    expect(screen.queryByText(/private@example.com/)).toBeNull();
  });

  it('reverts the like and shows the like_failed toast when the request fails', async () => {
    mocks.fetch.mockResolvedValue({ ok: false, json: () => Promise.resolve({}) });

    render(<CommentCard comment={baseComment} onChanged={vi.fn()} enableLike />);

    fireEvent.click(screen.getByRole('button', { name: 'Like' }));

    // Optimistic update flips the button before the request settles.
    expect(screen.getByRole('button', { name: 'Unlike' })).toBeTruthy();

    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith("Couldn't update like — please try again", 'warning')
    );

    // The failed request reverts the optimistic like.
    expect(screen.getByRole('button', { name: 'Like' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Unlike' })).toBeNull();
    expect(mocks.toast).toHaveBeenCalledTimes(1);
  });

  it('does not show the like_failed toast when the like succeeds', async () => {
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ likeCount: 1 }),
    });

    render(<CommentCard comment={baseComment} onChanged={vi.fn()} enableLike />);

    fireEvent.click(screen.getByRole('button', { name: 'Like' }));

    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(1));

    expect(screen.getByRole('button', { name: 'Unlike' })).toBeTruthy();
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('renders negative/high priority with distinct colors', () => {
    const comment: InboxComment = {
      ...baseComment,
      sentiment: 'negative',
      priority: 'high',
      sentimentConfidence: 0.88,
    };

    const { container } = render(<CommentCard comment={comment} onChanged={vi.fn()} />);

    const negativeBadge = container.querySelector('.text-dangerText');
    expect(negativeBadge).toBeTruthy();
    expect(screen.getByText(/negative/i)).toBeTruthy();
    expect(screen.getByText(/high/i)).toBeTruthy();
  });

  it('shows the reply action when the provider supports comment replies', () => {
    render(
      <CommentCard
        comment={{ ...baseComment, canReply: true }}
        onChanged={vi.fn()}
        enableReply
      />
    );

    expect(screen.getByText('Reply')).toBeTruthy();
  });

  it('hides the reply action when the provider does not support comment replies', () => {
    render(
      <CommentCard
        comment={{ ...baseComment, canReply: false }}
        onChanged={vi.fn()}
        enableReply
      />
    );

    expect(screen.queryByText('Reply')).toBeNull();
  });

  it('shows the like button when the provider supports comment likes', () => {
    render(
      <CommentCard
        comment={{ ...baseComment, canLike: true }}
        onChanged={vi.fn()}
        enableLike
      />
    );

    expect(screen.getByLabelText('Like')).toBeTruthy();
  });

  it('hides the like button when the provider does not support comment likes', () => {
    render(
      <CommentCard
        comment={{ ...baseComment, canLike: false }}
        onChanged={vi.fn()}
        enableLike
      />
    );

    expect(screen.queryByLabelText('Like')).toBeNull();
  });

  it('hides the like button when the provider capability is absent', () => {
    render(
      <CommentCard
        comment={{ ...baseComment, canLike: undefined }}
        onChanged={vi.fn()}
        enableLike
      />
    );

    expect(screen.queryByLabelText('Like')).toBeNull();
  });

  it('shows the refusal when the server flags a legacy LinkedIn comment id', async () => {
    mocks.fetch.mockResolvedValueOnce({
      ok: false,
      json: async () => ({ code: 'legacy_linkedin_comment_id' }),
    });
    render(<CommentCard comment={baseComment} onChanged={vi.fn()} enableLike />);

    fireEvent.click(screen.getByLabelText('Like'));

    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith(
        "This LinkedIn reply was saved before v1.7.0 and can't be liked on LinkedIn. Like it directly on LinkedIn instead.",
        'warning'
      )
    );
  });

  it('keeps the localized fallback for other like failures', async () => {
    mocks.fetch.mockResolvedValueOnce({
      ok: false,
      json: async () => ({ message: 'Internal server error' }),
    });
    render(<CommentCard comment={baseComment} onChanged={vi.fn()} enableLike />);

    fireEvent.click(screen.getByLabelText('Like'));

    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith(
        "Couldn't update like — please try again",
        'warning'
      )
    );
    expect(mocks.toast).not.toHaveBeenCalledWith(
      "This LinkedIn reply was saved before v1.7.0 and can't be liked on LinkedIn. Like it directly on LinkedIn instead.",
      'warning'
    );
  });

  it('hides Reply and explains the reconnect when comment sync is paused', () => {
    const comment: InboxComment = {
      ...baseComment,
      post: {
        ...baseComment.post!,
        integration: {
          ...baseComment.post!.integration!,
          commentsRefreshNeeded: true,
        },
      },
    };

    render(<CommentCard comment={comment} onChanged={vi.fn()} enableReply />);

    expect(screen.queryByText('Reply')).toBeNull();
    expect(
      screen.getByText(/Reconnect this channel to resume comment sync and replies/i)
    ).toBeTruthy();
  });

  describe('moderation mutation failures', () => {
    const teamMembers = [
      {
        roleId: 'role-member',
        user: {
          id: 'u1',
          email: 'bob@example.com',
          profile: { name: 'Bob' },
        },
      },
    ];
    const refused = (status: number, message: string) => ({
      ok: false,
      status,
      json: async () => ({ message }),
    });
    const httpFailures: [number, string][] = [
      [403, 'Forbidden'],
      [500, 'Internal server error'],
    ];
    const markHandledButton = () =>
      screen.getByRole('button', { name: 'Mark handled' }) as HTMLButtonElement;
    const statusButton = () =>
      screen.getByTitle('needs reply') as HTMLButtonElement;
    const openAssignSelect = () => {
      fireEvent.click(screen.getByRole('button', { name: 'Assign' }));
      return screen.getByRole('combobox') as HTMLSelectElement;
    };

    it.each(httpFailures)('warns and does not revalidate when marking handled returns %i', async (status, message) => {
      const onChanged = vi.fn();
      mocks.fetch.mockResolvedValueOnce(refused(status, message));

      render(<CommentCard comment={baseComment} onChanged={onChanged} />);
      fireEvent.click(markHandledButton());

      await waitFor(() =>
        expect(mocks.toast).toHaveBeenCalledWith(
          "Couldn't mark this comment as handled — please try again",
          'warning'
        )
      );
      expect(mocks.toast).toHaveBeenCalledTimes(1);
      expect(mocks.toast).not.toHaveBeenCalledWith(message, 'warning');
      expect(onChanged).not.toHaveBeenCalled();
      expect(markHandledButton().disabled).toBe(false);
    });

    it('warns and clears busy state when marking handled rejects', async () => {
      const onChanged = vi.fn();
      mocks.fetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));

      render(<CommentCard comment={baseComment} onChanged={onChanged} />);
      fireEvent.click(markHandledButton());

      await waitFor(() =>
        expect(mocks.toast).toHaveBeenCalledWith(
          "Couldn't mark this comment as handled — please try again",
          'warning'
        )
      );
      expect(mocks.toast).toHaveBeenCalledTimes(1);
      expect(onChanged).not.toHaveBeenCalled();
      expect(markHandledButton().disabled).toBe(false);
    });

    it('revalidates without warning when marking handled succeeds', async () => {
      const onChanged = vi.fn();

      render(<CommentCard comment={baseComment} onChanged={onChanged} />);
      fireEvent.click(markHandledButton());

      await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
      expect(mocks.toast).not.toHaveBeenCalled();
      expect(markHandledButton().disabled).toBe(false);
    });

    it.each(httpFailures)('warns and does not revalidate when status update returns %i', async (status, message) => {
      const onChanged = vi.fn();
      mocks.fetch.mockResolvedValueOnce(refused(status, message));

      render(
        <CommentCard comment={baseComment} onChanged={onChanged} enableStatusCycle />
      );
      fireEvent.click(statusButton());

      await waitFor(() =>
        expect(mocks.toast).toHaveBeenCalledWith(
          "Couldn't update the comment status — please try again",
          'warning'
        )
      );
      expect(mocks.toast).toHaveBeenCalledTimes(1);
      expect(mocks.toast).not.toHaveBeenCalledWith(message, 'warning');
      expect(onChanged).not.toHaveBeenCalled();
      expect(statusButton().disabled).toBe(false);
    });

    it('warns and clears busy state when a status update rejects', async () => {
      const onChanged = vi.fn();
      mocks.fetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));

      render(
        <CommentCard comment={baseComment} onChanged={onChanged} enableStatusCycle />
      );
      fireEvent.click(statusButton());

      await waitFor(() =>
        expect(mocks.toast).toHaveBeenCalledWith(
          "Couldn't update the comment status — please try again",
          'warning'
        )
      );
      expect(mocks.toast).toHaveBeenCalledTimes(1);
      expect(onChanged).not.toHaveBeenCalled();
      expect(statusButton().disabled).toBe(false);
    });

    it('revalidates without warning when a status update succeeds', async () => {
      const onChanged = vi.fn();

      render(
        <CommentCard comment={baseComment} onChanged={onChanged} enableStatusCycle />
      );
      fireEvent.click(statusButton());

      await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
      expect(mocks.toast).not.toHaveBeenCalled();
      expect(statusButton().disabled).toBe(false);
    });

    it.each(httpFailures)('keeps assignment open and warns when assignment returns %i', async (status, message) => {
      const onChanged = vi.fn();
      mocks.fetch.mockResolvedValueOnce(refused(status, message));

      render(
        <CommentCard
          comment={baseComment}
          onChanged={onChanged}
          teamMembers={teamMembers}
        />
      );
      const select = openAssignSelect();
      fireEvent.change(select, { target: { value: 'u1' } });

      await waitFor(() =>
        expect(mocks.toast).toHaveBeenCalledWith(
          "Couldn't update the comment assignment — please try again",
          'warning'
        )
      );
      expect(mocks.toast).toHaveBeenCalledTimes(1);
      expect(mocks.toast).not.toHaveBeenCalledWith(message, 'warning');
      expect(onChanged).not.toHaveBeenCalled();
      expect((screen.getByRole('combobox') as HTMLSelectElement).disabled).toBe(false);
    });

    it('keeps assignment open and clears busy state when assignment rejects', async () => {
      const onChanged = vi.fn();
      mocks.fetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));

      render(
        <CommentCard
          comment={baseComment}
          onChanged={onChanged}
          teamMembers={teamMembers}
        />
      );
      const select = openAssignSelect();
      fireEvent.change(select, { target: { value: 'u1' } });

      await waitFor(() =>
        expect(mocks.toast).toHaveBeenCalledWith(
          "Couldn't update the comment assignment — please try again",
          'warning'
        )
      );
      expect(mocks.toast).toHaveBeenCalledTimes(1);
      expect(onChanged).not.toHaveBeenCalled();
      expect((screen.getByRole('combobox') as HTMLSelectElement).disabled).toBe(false);
    });

    it('closes assignment and revalidates without warning when assignment succeeds', async () => {
      const onChanged = vi.fn();

      render(
        <CommentCard
          comment={baseComment}
          onChanged={onChanged}
          teamMembers={teamMembers}
        />
      );
      const select = openAssignSelect();
      fireEvent.change(select, { target: { value: 'u1' } });

      await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
      expect(screen.queryByRole('combobox')).toBeNull();
      expect(mocks.toast).not.toHaveBeenCalled();
    });
  });
});

describe('CommentCard relative time localization', () => {
  const originalLanguage = i18next.resolvedLanguage;

  beforeEach(() => {
    dayjs.locale('en');
    i18next.resolvedLanguage = 'de';
  });

  afterEach(() => {
    dayjs.locale('en');
    i18next.resolvedLanguage = originalLanguage;
  });

  it('renders the comment age in the selected UI language', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-09T12:00:00Z'));

    try {
      render(
        <CommentCard
          comment={{
            id: 'c1',
            content: 'Great post!',
            authorName: 'Alice',
            authorUsername: 'alice',
            authorPicture: null,
            platformCreatedAt: '2026-03-09T11:55:00Z',
            status: 'needs_reply',
            isOwn: false,
            likeCount: 0,
            likedByMe: false,
            assigneeId: null,
            post: {
              id: 'p1',
              content: 'Original post',
              integration: { name: 'Mastodon', providerIdentifier: 'mastodon' },
            },
          }}
          onChanged={vi.fn()}
        />
      );

      expect(screen.getByText('vor 5 Minuten')).toBeTruthy();
      expect(dayjs.locale()).toBe('en');
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders the handled age in the selected UI language', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-09T12:00:00Z'));

    try {
      render(
        <CommentCard
          comment={{
            id: 'c1',
            content: 'Great post!',
            authorName: 'Alice',
            authorUsername: 'alice',
            authorPicture: null,
            platformCreatedAt: '2026-03-09T12:00:00Z',
            status: 'handled',
            handledAt: '2026-03-07T12:00:00Z',
            handledBy: { id: 'user-1', email: 'b@x' },
            isOwn: false,
            likeCount: 0,
            likedByMe: false,
            assigneeId: null,
            post: {
              id: 'p1',
              content: 'Original post',
              integration: { name: 'Mastodon', providerIdentifier: 'mastodon' },
            },
          }}
          onChanged={vi.fn()}
        />
      );

      expect(screen.getByText(/vor 2 Tagen/)).toBeTruthy();
      expect(dayjs.locale()).toBe('en');
    } finally {
      vi.useRealTimers();
    }
  });

});
