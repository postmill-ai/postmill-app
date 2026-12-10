import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { CommentCard, InboxComment } from './comment.card';

const openModalMock = vi.fn();

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({}) }),
}));

vi.mock('@postmill-ai/frontend/components/shared/provider-icon', () => ({
  default: ({ name }: { name: string }) => <span data-testid="provider-icon">{name}</span>,
}));

vi.mock('@postmill-ai/frontend/components/launches/post-detail/comment.composer', () => ({
  CommentComposer: ({ postContent, parentCommentText }: any) => (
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
});
