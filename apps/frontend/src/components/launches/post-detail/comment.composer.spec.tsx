import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';

const mockFetchFn = vi.fn();

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetchFn,
}));

// The saved-replies picker fetches on open; stub it so the composer's fetch mock
// is only consumed by the requests under test (send / AI draft).
vi.mock('@postmill-ai/frontend/components/comments/saved-replies', () => ({
  SavedRepliesMenu: () => <div data-testid="saved-replies-menu" />,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string, options?: Record<string, unknown>) =>
      (fallback || key).replace(/\{\{(\w+)\}\}/g, (_, name: string) =>
        String(options?.[name] ?? '')
      ),
  }),
}));

import { CommentComposer } from './comment.composer';

const defaultProps = {
  postId: 'post-1',
  onClose: vi.fn(),
  integrationName: 'Twitter',
  onSubmitted: vi.fn(),
};

describe('CommentComposer', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  function typeMessage(text: string) {
    const textarea = screen.getByLabelText('Reply');
    fireEvent.change(textarea, { target: { value: text } });
  }

  it('sends post and parent comment as separate AI drafting contexts', async () => {
    mockFetchFn.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ suggestion: 'Draft' }),
    });
    render(
      <CommentComposer
        {...defaultProps}
        replyToCommentId="c1"
        postContent="Original post"
        parentCommentText="Parent comment"
      />
    );

    await act(async () => {
      fireEvent.click(screen.getByText('✨ Draft with AI'));
    });

    await vi.waitFor(() => {
      expect(mockFetchFn).toHaveBeenCalledWith('/ai/comment-reply', {
        method: 'POST',
        body: JSON.stringify({
          commentId: 'c1',
          postContent: 'Original post',
          commentContent: 'Parent comment',
        }),
      });
    });
  });

  it('shows the localized rate-limit notice for a throttled AI draft', async () => {
    mockFetchFn.mockResolvedValueOnce({
      ok: false,
      status: 429,
      json: async () => ({
        statusCode: 429,
        message: 'ThrottlerException: Too Many Requests',
      }),
    });
    render(<CommentComposer {...defaultProps} />);

    await act(async () => {
      fireEvent.click(screen.getByText('✨ Draft with AI'));
    });

    await vi.waitFor(() => {
      expect(screen.queryByText(/ThrottlerException/)).toBeNull();
      expect(
        screen.getByText('Too many requests. Please slow down and try again in a moment.')
      ).toBeTruthy();
    });
  });

  it.each([
    [
      422,
      {
        message:
          'AI is not configured for this organization. Go to Settings → AI to configure a provider.',
      },
      'AI is not configured for this organization. Go to Settings → AI to configure a provider.',
    ],
    [
      429,
      { error: 'BudgetExceeded', message: 'org_budget_exceeded' },
      'AI budget exceeded — contact your admin to increase limits.',
    ],
  ])(
    'renders the deliberate %i AI draft error',
    async (status, body, expected) => {
      mockFetchFn.mockResolvedValueOnce({
        ok: false,
        status,
        json: async () => body,
      });
      render(<CommentComposer {...defaultProps} />);

      await act(async () => {
        fireEvent.click(screen.getByText('✨ Draft with AI'));
      });

      await vi.waitFor(() => {
        expect(screen.getByText(expected)).toBeTruthy();
      });
    }
  );

  it('shows "Replying as {integrationName}" text', () => {
    render(<CommentComposer {...defaultProps} integrationName="Twitter" />);
    expect(screen.getByText('Replying as Twitter')).toBeTruthy();
  });

  it('does not offer saved replies by default (post-detail thread)', () => {
    render(<CommentComposer {...defaultProps} />);
    expect(screen.queryByTestId('saved-replies-menu')).toBeNull();
  });

  it('offers saved replies when the Inbox enables them', () => {
    render(<CommentComposer {...defaultProps} enableSavedReplies />);
    expect(screen.getByTestId('saved-replies-menu')).toBeTruthy();
  });

  it('shows different integration name', () => {
    render(<CommentComposer {...defaultProps} integrationName="Instagram" />);
    expect(screen.getByText('Replying as Instagram')).toBeTruthy();
  });

  it('submit button is disabled when message is empty', () => {
    render(<CommentComposer {...defaultProps} />);
    const sendButton = screen.getByText('Send');
    expect(sendButton.hasAttribute('disabled')).toBe(true);
  });

  it('submit button is disabled when message is only whitespace', () => {
    render(<CommentComposer {...defaultProps} />);
    typeMessage('   ');
    const sendButton = screen.getByText('Send');
    expect(sendButton.hasAttribute('disabled')).toBe(true);
  });

  it('submit button is enabled when message has content', () => {
    render(<CommentComposer {...defaultProps} />);
    typeMessage('Hello');
    const sendButton = screen.getByText('Send');
    expect(sendButton.hasAttribute('disabled')).toBe(false);
  });

  it('submit button shows "Sending..." when sending', async () => {
    mockFetchFn.mockReturnValueOnce(new Promise(() => {}));
    render(<CommentComposer {...defaultProps} />);
    typeMessage('Hello');
    await act(async () => {
      screen.getByText('Send').click();
    });
    expect(screen.getByText('Sending...')).toBeTruthy();
  });

  it('submit button is disabled when sending', async () => {
    mockFetchFn.mockReturnValueOnce(new Promise(() => {}));
    render(<CommentComposer {...defaultProps} />);
    typeMessage('Hello');
    await act(async () => {
      screen.getByText('Send').click();
    });
    expect(screen.getByText('Sending...').hasAttribute('disabled')).toBe(true);
  });

  it('calls POST /posts/:postId/social-comments for top-level reply', async () => {
    mockFetchFn.mockResolvedValueOnce({ ok: true });
    render(<CommentComposer {...defaultProps} />);
    typeMessage('Hello world');
    screen.getByText('Send').click();
    expect(mockFetchFn).toHaveBeenCalledWith(
      '/posts/post-1/social-comments',
      {
        method: 'POST',
        headers: { 'X-Idempotency-Key': expect.any(String) },
        body: JSON.stringify({ message: 'Hello world' }),
      }
    );
  });

  it('calls POST /posts/:postId/social-comments/:commentId/reply when replyToCommentId is set', async () => {
    mockFetchFn.mockResolvedValueOnce({ ok: true });
    render(
      <CommentComposer {...defaultProps} replyToCommentId="c1" />
    );
    typeMessage('Reply text');
    screen.getByText('Send').click();
    expect(mockFetchFn).toHaveBeenCalledWith(
      '/posts/post-1/social-comments/c1/reply',
      {
        method: 'POST',
        headers: { 'X-Idempotency-Key': expect.any(String) },
        body: JSON.stringify({ message: 'Reply text' }),
      }
    );
  });

  it('reuses the idempotency key when retrying the same message and rotates it for a changed message', async () => {
    mockFetchFn.mockResolvedValueOnce({
      ok: false,
      text: () => Promise.resolve('Error'),
    });
    render(<CommentComposer {...defaultProps} />);
    typeMessage('Hello');
    await act(async () => {
      screen.getByText('Send').click();
    });
    await vi.waitFor(() => {
      expect(screen.getByText('Error')).toBeTruthy();
    });

    mockFetchFn.mockResolvedValueOnce({
      ok: false,
      text: () => Promise.resolve('Error'),
    });
    await act(async () => {
      screen.getByText('Send').click();
    });
    expect(mockFetchFn).toHaveBeenCalledTimes(2);
    const firstKey =
      mockFetchFn.mock.calls[0][1].headers['X-Idempotency-Key'];
    const retryKey =
      mockFetchFn.mock.calls[1][1].headers['X-Idempotency-Key'];
    expect(firstKey).toBeTruthy();
    expect(retryKey).toBe(firstKey);

    typeMessage('Hello again');
    mockFetchFn.mockResolvedValueOnce({
      ok: false,
      text: () => Promise.resolve('Error'),
    });
    await act(async () => {
      screen.getByText('Send').click();
    });
    expect(mockFetchFn).toHaveBeenCalledTimes(3);
    const changedKey =
      mockFetchFn.mock.calls[2][1].headers['X-Idempotency-Key'];
    expect(changedKey).not.toBe(firstKey);
  });

  it('shows error message on API failure with response text', async () => {
    mockFetchFn.mockResolvedValueOnce({
      ok: false,
      text: () => Promise.resolve('Rate limit exceeded'),
    });
    render(<CommentComposer {...defaultProps} />);
    typeMessage('Hello');
    screen.getByText('Send').click();
    await vi.waitFor(() => {
      expect(screen.getByText('Rate limit exceeded')).toBeTruthy();
    });
  });

  it('shows fallback error message on API failure without response text', async () => {
    mockFetchFn.mockResolvedValueOnce({
      ok: false,
      text: () => Promise.resolve(''),
    });
    render(<CommentComposer {...defaultProps} />);
    typeMessage('Hello');
    screen.getByText('Send').click();
    await vi.waitFor(() => {
      expect(screen.getByText('Failed to send reply')).toBeTruthy();
    });
  });

  it('shows the message from a JSON error body instead of the raw JSON', async () => {
    mockFetchFn.mockResolvedValueOnce({
      ok: false,
      text: () =>
        Promise.resolve(
          JSON.stringify({
            statusCode: 400,
            message: 'Post not found or missing release ID',
            error: 'Bad Request',
          })
        ),
    });
    render(<CommentComposer {...defaultProps} />);
    typeMessage('Hello');
    screen.getByText('Send').click();
    await vi.waitFor(() => {
      expect(
        screen.getByText('Post not found or missing release ID')
      ).toBeTruthy();
    });
    expect(screen.queryByText(/statusCode/)).toBeNull();
  });

  it('does not show an HTML error page as the reply error', async () => {
    mockFetchFn.mockResolvedValueOnce({
      ok: false,
      text: () => Promise.resolve('<html><body>Bad gateway</body></html>'),
    });
    render(<CommentComposer {...defaultProps} />);
    typeMessage('Hello');
    screen.getByText('Send').click();
    await vi.waitFor(() => {
      expect(screen.getByText('Failed to send reply')).toBeTruthy();
    });
    expect(screen.queryByText(/Bad gateway/)).toBeNull();
  });

  it('shows a reconnect prompt for a CHANNEL_AUTHORIZATION_REJECTED reply error', async () => {
    const onReconnect = vi.fn();
    const channel = {
      id: 'channel-1',
      providerIdentifier: 'slack',
      providerConfigId: 'config-1',
    };
    mockFetchFn.mockResolvedValueOnce({
      ok: false,
      text: () =>
        Promise.resolve(
          JSON.stringify({
            msg: 'This channel needs to be reconnected before you can reply to comments.',
            code: 'CHANNEL_AUTHORIZATION_REJECTED',
          })
        ),
    });
    render(
      <CommentComposer
        {...defaultProps}
        channel={channel}
        onReconnect={onReconnect}
      />
    );
    typeMessage('Hello');
    screen.getByText('Send').click();
    await vi.waitFor(() => {
      expect(
        screen.getByText(
          'This channel needs to be reconnected before you can reply. Reconnect to resume replies.'
        )
      ).toBeTruthy();
    });
    expect(
      screen.queryByText(
        'This channel needs to be reconnected before you can reply to comments.'
      )
    ).toBeNull();
    fireEvent.click(screen.getByText('Reconnect'));
    expect(onReconnect).toHaveBeenCalledWith(channel);
  });

  it('calls onSubmitted on success', async () => {
    const onSubmitted = vi.fn();
    mockFetchFn.mockResolvedValueOnce({ ok: true });
    render(
      <CommentComposer {...defaultProps} onSubmitted={onSubmitted} />
    );
    typeMessage('Hello');
    screen.getByText('Send').click();
    await vi.waitFor(() => {
      expect(onSubmitted).toHaveBeenCalledOnce();
    });
  });

  it('clears message after successful send', async () => {
    mockFetchFn.mockResolvedValueOnce({ ok: true });
    render(<CommentComposer {...defaultProps} />);
    typeMessage('Hello');
    screen.getByText('Send').click();
    await vi.waitFor(() => {
      const textarea = screen.getByLabelText('Reply') as HTMLTextAreaElement;
      expect(textarea.value).toBe('');
    });
  });

  it('does not call onSubmitted on API failure', async () => {
    const onSubmitted = vi.fn();
    mockFetchFn.mockResolvedValueOnce({
      ok: false,
      text: () => Promise.resolve('Error'),
    });
    render(
      <CommentComposer {...defaultProps} onSubmitted={onSubmitted} />
    );
    typeMessage('Hello');
    screen.getByText('Send').click();
    await vi.waitFor(() => {
      expect(screen.getByText('Error')).toBeTruthy();
    });
    expect(onSubmitted).not.toHaveBeenCalled();
  });

  it('sends message on Cmd+Enter', async () => {
    mockFetchFn.mockResolvedValueOnce({ ok: true });
    render(<CommentComposer {...defaultProps} />);
    const textarea = screen.getByLabelText('Reply');
    fireChange(textarea, 'Hello');
    fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true });
    await vi.waitFor(() => {
      expect(mockFetchFn).toHaveBeenCalledWith(
        '/posts/post-1/social-comments',
        expect.any(Object)
      );
    });
  });

  it('sends message on Ctrl+Enter', async () => {
    mockFetchFn.mockResolvedValueOnce({ ok: true });
    render(<CommentComposer {...defaultProps} />);
    const textarea = screen.getByLabelText('Reply');
    fireChange(textarea, 'World');
    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true });
    await vi.waitFor(() => {
      expect(mockFetchFn).toHaveBeenCalledWith(
        '/posts/post-1/social-comments',
        expect.any(Object)
      );
    });
  });

  it('does not send on plain Enter without meta or ctrl', () => {
    mockFetchFn.mockResolvedValueOnce({ ok: true });
    render(<CommentComposer {...defaultProps} />);
    const textarea = screen.getByLabelText('Reply');
    fireChange(textarea, 'No send');
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(mockFetchFn).not.toHaveBeenCalled();
  });

  it('shows placeholder text in textarea', () => {
    render(<CommentComposer {...defaultProps} />);
    const textarea = screen.getByLabelText('Reply');
    expect(textarea.getAttribute('placeholder')).toBe('Write a reply...');
  });

  it('calls onClose when Cancel button is clicked', () => {
    const onClose = vi.fn();
    render(<CommentComposer {...defaultProps} onClose={onClose} />);
    screen.getByText('Cancel').click();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('Cancel button is disabled when sending', async () => {
    mockFetchFn.mockReturnValueOnce(new Promise(() => {}));
    render(<CommentComposer {...defaultProps} />);
    typeMessage('Hello');
    fireEvent.click(screen.getByText('Send'));
    await vi.waitFor(() => {
      expect((screen.getByText('Cancel') as HTMLButtonElement).disabled).toBe(true);
    });
  });

  it('disables Summarize without comment context and makes no request', async () => {
    render(<CommentComposer {...defaultProps} replyToCommentId="c1" />);
    const summarize = screen.getByText('📋 Summarize') as HTMLButtonElement;
    expect(summarize.disabled).toBe(true);
    fireEvent.click(summarize);
    await act(async () => {});
    expect(mockFetchFn).not.toHaveBeenCalled();
  });

  it('disables Summarize when the comment context is only whitespace', () => {
    render(
      <CommentComposer
        {...defaultProps}
        replyToCommentId="c1"
        parentCommentText="   "
      />
    );
    expect(
      (screen.getByText('📋 Summarize') as HTMLButtonElement).disabled
    ).toBe(true);
  });

  it('sends the summary action with the DTO-required comment context', async () => {
    mockFetchFn.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ summary: 'A concise summary' }),
    });
    render(
      <CommentComposer
        {...defaultProps}
        replyToCommentId="c1"
        parentCommentText="Original comment"
      />
    );
    fireEvent.click(screen.getByText('📋 Summarize'));
    await vi.waitFor(() => {
      expect(mockFetchFn).toHaveBeenCalledWith('/ai/comment-reply', {
        method: 'POST',
        body: JSON.stringify({
          commentId: 'c1',
          postContent: 'Original comment',
          action: 'summary',
        }),
      });
    });
  });

  it('fills the reply editor with the returned summary', async () => {
    mockFetchFn.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ summary: 'A concise summary' }),
    });
    render(
      <CommentComposer
        {...defaultProps}
        replyToCommentId="c1"
        parentCommentText="Original comment"
      />
    );
    fireEvent.click(screen.getByText('📋 Summarize'));
    await vi.waitFor(() => {
      const textarea = screen.getByLabelText('Reply') as HTMLTextAreaElement;
      expect(textarea.value).toBe('A concise summary');
    });
  });

  it('shows summarize_failed when the summary request fails without a status', async () => {
    mockFetchFn.mockRejectedValueOnce(new Error('network down'));
    render(
      <CommentComposer
        {...defaultProps}
        replyToCommentId="c1"
        parentCommentText="Original comment"
      />
    );
    fireEvent.click(screen.getByText('📋 Summarize'));
    await vi.waitFor(() => {
      expect(
        screen.getByText('Summarize failed. Please try again.')
      ).toBeTruthy();
    });
  });
});

function fireChange(element: HTMLElement, value: string) {
  fireEvent.change(element, { target: { value } });
}
