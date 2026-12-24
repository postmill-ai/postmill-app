import React from 'react';
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, act } from '@testing-library/react';

// ---- mock the heavy module graph agent.chat imports so we can load it under
// jsdom and render <LoadMessages> in isolation. Only the identifiers used at
// module-eval time need to resolve. ----

const setMessages = vi.fn();
const toastShow = vi.fn();
const routerReplace = vi.fn();

const copilotKitProps = vi.fn();
vi.mock('@copilotkit/react-core', () => ({
  CopilotKit: ({ children, ...props }: any) => {
    copilotKitProps(props);
    return <>{children}</>;
  },
  useCopilotAction: (): undefined => undefined,
  useDefaultTool: (): undefined => undefined,
  useCopilotChatInternal: () => ({ setMessages, messages: [] as never[] }),
}));

vi.mock('@copilotkit/react-ui', () => ({
  CopilotChat: () => <div />,
}));

vi.mock('@postmill-ai/frontend/components/composer/composer', () => ({
  Composer: () => <div />,
}));

vi.mock('@postmill-ai/frontend/components/agents/agent', () => ({
  MediaPortal: () => <div />,
  PropertiesContext: React.createContext({ properties: [] }),
}));

vi.mock('@postmill-ai/frontend/components/agents/agent.input', () => ({
  Input: () => <div />,
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: vi.fn() }),
}));

vi.mock('@postmill-ai/frontend/components/launches/helpers/use.existing.data', () => ({
  ExistingDataContextProvider: ({ children }: any) => <>{children}</>,
}));

vi.mock('@postmill-ai/frontend/components/shared/safe-content', () => ({
  SafeContent: () => <div />,
}));

vi.mock('@postmill-ai/frontend/components/agent/agent-context-bridge', () => ({
  AgentContextBridge: (): null => null,
}));

vi.mock('@postmill-ai/frontend/components/layout/use-ai-active', () => ({
  useAiActive: () => true,
  AI_SETUP_HREF: '/settings/ai/llm-providers',
}));

vi.mock('@postmill-ai/react/form/button', () => ({
  Button: ({ children, ...p }: any) => <button {...p}>{children}</button>,
}));

vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({ backendUrl: 'http://x' }),
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: toastShow }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_k: string, fallback?: string) => fallback || _k,
}));

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'new' }),
  useRouter: () => ({ push: vi.fn(), replace: routerReplace }),
}));

vi.mock('swr', () => ({
  default: vi.fn(),
  useSWRConfig: () => ({ mutate: vi.fn() }),
}));

// A controllable fetch: each call parks a resolver keyed by url so the test can
// resolve responses in an arbitrary (racing) order.
const resolvers = new Map<string, (messages: any[], status?: number) => void>();
const fetchMock = vi.fn((url: string, init: RequestInit) => {
  return new Promise((resolveResponse) => {
    resolvers.set(url, (messages: any[], status = 200) =>
      resolveResponse({ status, json: () => Promise.resolve({ messages }) })
    );
  });
});

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

import {
  AgentChat,
  LoadMessages,
  SPECIALIST_BY_TOOL,
  PendingApprovalCard,
  ConfirmCommentReplyCard,
  ToolCallCard,
} from './agent.chat';
import { fireEvent, waitFor } from '@testing-library/react';

const msg = (content: string) => ({ role: 'user', content: { content } });

describe('LoadMessages thread-switch race (7.1)', () => {
  beforeEach(() => {
    setMessages.mockClear();
    fetchMock.mockClear();
    toastShow.mockClear();
    routerReplace.mockClear();
    resolvers.clear();
  });

  it('redirects to a fresh chat with a toast when the thread is unknown to the org (404)', async () => {
    render(<LoadMessages id="GONE" />);
    await act(async () => {
      resolvers.get('/copilot/GONE/list')!([], 404);
    });

    // Never setMessages([]) — that would render the welcome screen and look
    // like lost history. Say what happened and go to a new chat instead.
    expect(setMessages).not.toHaveBeenCalled();
    expect(toastShow).toHaveBeenCalledWith('Conversation not found', 'warning');
    expect(routerReplace).toHaveBeenCalledWith('/agents');
  });

  it('fetches once per thread — unstable t/toaster/router identities must not re-fire the effect', async () => {
    // The spec's useT mock returns a NEW function every render (like the real
    // one). Depending on it made the effect re-fire per render: a fetch storm
    // that tripped the API throttle (429s) in prod.
    const view = render(<LoadMessages id="R" />);
    await act(async () => {
      resolvers.get('/copilot/R/list')!([msg('x')]);
    });
    view.rerender(<LoadMessages id="R" />);
    view.rerender(<LoadMessages id="R" />);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a slow response for a previous thread never overwrites the current one", async () => {
    const view = render(<LoadMessages id="A" />);
    // Switch to thread B before A's fetch resolves.
    view.rerender(<LoadMessages id="B" />);

    // B resolves first (fresh thread).
    await act(async () => {
      resolvers.get('/copilot/B/list')!([msg('B')]);
    });
    // A resolves late — its effect was cancelled on switch, so it must be ignored.
    await act(async () => {
      resolvers.get('/copilot/A/list')!([msg('A')]);
    });

    const applied = setMessages.mock.calls
      .map((c) => c[0])
      .filter((arg) => Array.isArray(arg) && arg.length > 0);

    // The only non-empty apply is B; A's stale response was dropped.
    expect(applied).toHaveLength(1);
    expect(applied[0][0].content).toBe('B');
    expect(
      applied.some((arr) => arr.some((m: any) => m.content === 'A'))
    ).toBe(false);
  });

  it('maps format-2 memory rows (parts-only content) to text and drops tool-only messages', async () => {
    render(<LoadMessages id="T" />);
    await act(async () => {
      resolvers.get('/copilot/T/list')!([
        { id: '1', role: 'user', content: { content: 'hello' } },
        {
          id: '2',
          role: 'assistant',
          content: { parts: [{ type: 'text', text: 'hi there' }] },
        },
        // tool-only assistant row: no text anywhere — must not render as an
        // empty bubble.
        { id: '3', role: 'assistant', content: { parts: [{ type: 'tool-invocation' }] } },
        { id: '4', role: 'system', content: 'hidden' },
      ]);
    });

    const applied = setMessages.mock.calls
      .map((c) => c[0])
      .filter((arg) => Array.isArray(arg) && arg.length > 0);
    expect(applied).toHaveLength(1);
    expect(applied[0]).toEqual([
      { id: '1', role: 'user', content: 'hello' },
      { id: '2', role: 'assistant', content: 'hi there' },
    ]);
  });
});

// ---- 7.3: the visibility map must cover every real backend tool name. The
// backend arrays live in modules with heavy server deps, so read them off disk
// (import-free) and assert the frontend map is in lockstep — this fails if a
// tool is renamed/added on the backend without updating SPECIALIST_BY_TOOL. ----

const repoRoot = (): string => {
  let dir = process.cwd();
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(dir, 'libraries/nestjs-libraries'))) return dir;
    dir = join(dir, '..');
  }
  throw new Error('repo root not found from ' + process.cwd());
};

const readToolNames = (relPath: string, arrayName: string): string[] => {
  const src = readFileSync(join(repoRoot(), relPath), 'utf8');
  const block = src.match(
    new RegExp(`${arrayName}\\s*=\\s*\\[([\\s\\S]*?)\\]`)
  );
  if (!block) throw new Error(`could not find ${arrayName} in ${relPath}`);
  return [...block[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
};

describe('SPECIALIST_BY_TOOL is in lockstep with backend tool names (7.3)', () => {
  const cases: Array<[string, string, string]> = [
    ['libraries/nestjs-libraries/src/chat/agents/content.agent.ts', 'CONTENT_TOOL_NAMES', 'content'],
    ['libraries/nestjs-libraries/src/chat/agents/media.agent.ts', 'MEDIA_TOOL_NAMES', 'media'],
    ['libraries/nestjs-libraries/src/chat/agents/analytics.agent.ts', 'ANALYTICS_TOOL_NAMES', 'analytics'],
    ['libraries/nestjs-libraries/src/chat/agents/ops.agent.ts', 'OPS_TOOL_NAMES', 'ops'],
    ['libraries/nestjs-libraries/src/chat/load.tools.service.ts', 'SUPERVISOR_TOOL_NAMES', 'ops'],
  ];

  it.each(cases)('%s → maps every tool to %s', (file, arrayName, specialist) => {
    const names = readToolNames(file, arrayName);
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      expect(SPECIALIST_BY_TOOL[name]).toBe(specialist);
    }
  });

  it('maps the supervisor delegation tools', () => {
    expect(SPECIALIST_BY_TOOL['agent-content']).toBe('content');
    expect(SPECIALIST_BY_TOOL['agent-media']).toBe('media');
    expect(SPECIALIST_BY_TOOL['agent-analytics']).toBe('analytics');
    expect(SPECIALIST_BY_TOOL['agent-ops']).toBe('ops');
  });
});

// 3.2 — an ambiguous approve failure must not double-dispatch: a retry re-sends the
// SAME X-Idempotency-Key so the server can dedupe.
describe('PendingApprovalCard idempotency (3.2)', () => {
  const pending = {
    key: 'comment:p1::0',
    kind: 'comment' as const,
    draft: { action: 'reply', postId: 'p1', message: 'hi there' },
  };

  beforeEach(() => {
    fetchMock.mockReset();
  });

  it('a retry after a network error re-sends the same idempotency key', async () => {
    fetchMock
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValueOnce({ ok: true, text: async () => '', json: async () => ({}) });

    const view = render(<PendingApprovalCard pending={pending} />);
    const approveBtn = () =>
      Array.from(view.container.querySelectorAll('button')).find((b) =>
        /approve|sending/i.test(b.textContent || '')
      )!;

    // First attempt fails (ambiguous — server may have accepted).
    await act(async () => {
      fireEvent.click(approveBtn());
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    // Retry — the card is still offering Approve (resolved stayed null).
    await act(async () => {
      fireEvent.click(approveBtn());
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    const key1 = new Headers(fetchMock.mock.calls[0][1].headers).get('X-Idempotency-Key');
    const key2 = new Headers(fetchMock.mock.calls[1][1].headers).get('X-Idempotency-Key');
    expect(key1).toBeTruthy();
    expect(key2).toBe(key1);
    // Same outward route both times.
    expect(fetchMock.mock.calls[0][0]).toBe('/posts/p1/social-comments');
  });
});

// KAN-925 — when the channel can't accept replies the REST route answers with a
// machine code. The cards must show the translated copy, not the server's English
// message.
describe('comment approval cards localize channel reply failures', () => {
  const unsupportedResponse = () => ({
    ok: false,
    status: 400,
    text: async () =>
      JSON.stringify({
        statusCode: 400,
        message: 'Replying to comments is not supported for this channel',
        code: 'comment_reply_unsupported',
      }),
  });

  beforeEach(() => {
    fetchMock.mockReset();
    toastShow.mockClear();
  });

  it('PendingApprovalCard shows translated text instead of the raw server message', async () => {
    fetchMock.mockResolvedValueOnce(unsupportedResponse());

    const view = render(
      <PendingApprovalCard
        pending={{
          key: 'comment:p1:c1:0',
          kind: 'comment',
          draft: { action: 'replyToComment', postId: 'p1', commentId: 'c1', message: 'hi' },
        }}
      />
    );

    const approveBtn = Array.from(view.container.querySelectorAll('button')).find(
      (b) => /approve|sending/i.test(b.textContent || '')
    )!;
    await act(async () => {
      fireEvent.click(approveBtn);
    });

    await waitFor(() =>
      expect(toastShow).toHaveBeenCalledWith(
        "Replies aren't available for this channel yet",
        'warning'
      )
    );
    expect(toastShow).not.toHaveBeenCalledWith(
      'Replying to comments is not supported for this channel',
      'warning'
    );
  });

  it('ConfirmCommentReplyCard shows translated text instead of the raw server message', async () => {
    fetchMock.mockResolvedValueOnce(unsupportedResponse());
    const onRespond = vi.fn();

    const view = render(
      <ConfirmCommentReplyCard
        postId="p1"
        commentId="c1"
        message="hi"
        onRespond={onRespond}
      />
    );

    const approveBtn = Array.from(view.container.querySelectorAll('button')).find(
      (b) => /approve|sending/i.test(b.textContent || '')
    )!;
    await act(async () => {
      fireEvent.click(approveBtn);
    });

    await waitFor(() =>
      expect(toastShow).toHaveBeenCalledWith(
        "Replies aren't available for this channel yet",
        'warning'
      )
    );
    expect(toastShow).not.toHaveBeenCalledWith(
      'Replying to comments is not supported for this channel',
      'warning'
    );
  });
});

describe('PendingApprovalCard server-held approval (KAN-1161)', () => {
  const pending = {
    key: 'action:abcdef123456:0',
    kind: 'action' as const,
    draft: {
      confirmationId: 'abcdef123456',
      summary: 'Delete post group g-1 (every channel in the group)',
      toolId: 'deletePost',
    },
  };

  beforeEach(() => {
    fetchMock.mockReset();
  });

  it('shows the human summary and approves through the confirmation endpoint', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      text: async () => '{"designId":"design-1","previewFileId":"file-1"}',
      json: async () => ({ designId: 'design-1', previewFileId: 'file-1' }),
    });

    const view = render(<PendingApprovalCard pending={pending} />);
    expect(view.getByText(/Delete post group g-1/)).toBeTruthy();

    const approveBtn = () =>
      Array.from(view.container.querySelectorAll('button')).find((b) =>
        /approve|sending/i.test(b.textContent || '')
      )!;
    await act(async () => {
      fireEvent.click(approveBtn());
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    expect(fetchMock.mock.calls[0][0]).toBe(
      '/copilot/confirmations/abcdef123456'
    );
    expect(fetchMock.mock.calls[0][1].method).toBe('POST');
    // The approved result is surfaced (not just a toast): the design link and
    // the generated preview file are reachable from the card.
    await waitFor(() => {
      expect(
        view.container.querySelector('a[href="/media/designer?designId=design-1"]')
      ).toBeTruthy();
      expect(
        view.container.querySelector('a[href="/files?highlight=file-1"]')
      ).toBeTruthy();
    });
  });

  it('shows the full parked summary, not a 140-character preview', () => {
    const tail = 'TAIL-OF-THE-SCHEDULED-POST';
    const longPending = {
      key: 'action:abcdef123456:0',
      kind: 'action' as const,
      draft: {
        confirmationId: 'abcdef123456',
        summary: `1 post(s): Schedule on channel int-1 at 2026-09-15T10:00:00Z (UTC) — "${'x'.repeat(200)} ${tail}"`,
        toolId: 'schedulePostTool',
      },
    };
    const view = render(<PendingApprovalCard pending={longPending} />);
    expect(view.getByText(new RegExp(tail))).toBeTruthy();
  });

  it('rejecting a server-held draft never calls the API', async () => {
    const view = render(<PendingApprovalCard pending={pending} />);
    const rejectBtn = () =>
      Array.from(view.container.querySelectorAll('button')).find((b) =>
        /reject/i.test(b.textContent || '')
      )!;
    await act(async () => {
      fireEvent.click(rejectBtn());
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(view.getByText('Rejected')).toBeTruthy();
  });

  it('a retry after an ambiguous network error re-sends the same key and shows the replayed result', async () => {
    fetchMock.mockReset();
    fetchMock
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => '{"designId":"design-1","previewFileId":"file-1"}',
        json: async () => ({ designId: 'design-1', previewFileId: 'file-1' }),
      });

    const view = render(<PendingApprovalCard pending={pending} />);
    const approveBtn = () =>
      Array.from(view.container.querySelectorAll('button')).find((b) =>
        /approve|sending/i.test(b.textContent || '')
      )!;

    await act(async () => {
      fireEvent.click(approveBtn());
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    // The card is still retryable after an ambiguous failure.
    expect(approveBtn()).toBeTruthy();

    await act(async () => {
      fireEvent.click(approveBtn());
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    expect(fetchMock.mock.calls[0][0]).toBe(
      '/copilot/confirmations/abcdef123456'
    );
    expect(fetchMock.mock.calls[1][0]).toBe(
      '/copilot/confirmations/abcdef123456'
    );
    const key1 = new Headers(fetchMock.mock.calls[0][1].headers).get('X-Idempotency-Key');
    const key2 = new Headers(fetchMock.mock.calls[1][1].headers).get('X-Idempotency-Key');
    expect(key1).toBeTruthy();
    expect(key2).toBe(key1);
    await waitFor(() => {
      expect(
        view.container.querySelector('a[href="/media/designer?designId=design-1"]')
      ).toBeTruthy();
      expect(
        view.container.querySelector('a[href="/files?highlight=file-1"]')
      ).toBeTruthy();
    });
  });

  it('makes a definitive server error terminal and asks for a fresh draft', async () => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 400,
      text: async () =>
        JSON.stringify({ statusCode: 400, message: 'Monthly post limit reached' }),
    });

    const view = render(<PendingApprovalCard pending={pending} />);
    const approveBtn = () =>
      Array.from(view.container.querySelectorAll('button')).find((b) =>
        /approve|sending/i.test(b.textContent || '')
      )!;
    await act(async () => {
      fireEvent.click(approveBtn());
    });
    await waitFor(() =>
      expect(view.getByText('Monthly post limit reached')).toBeTruthy()
    );
    expect(
      view.getByText(/Ask the assistant to create a new draft/i)
    ).toBeTruthy();
    expect(
      Array.from(view.container.querySelectorAll('button')).some((b) =>
        /approve/i.test(b.textContent || '')
      )
    ).toBe(false);
    expect(toastShow).toHaveBeenCalledWith('Monthly post limit reached', 'warning');
  });

  it('keeps a 409 in-flight approval retryable with the same key', async () => {
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce({
        ok: false,
        status: 409,
        text: async () =>
          JSON.stringify({
            statusCode: 409,
            code: 'confirmation_executing',
            message: 'This action is already being processed. Please try again.',
          }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => '{"id":"post-1"}',
        json: async () => ({ id: 'post-1' }),
      });

    const view = render(<PendingApprovalCard pending={pending} />);
    const approveBtn = () =>
      Array.from(view.container.querySelectorAll('button')).find((b) =>
        /approve|sending/i.test(b.textContent || '')
      )!;
    await act(async () => {
      fireEvent.click(approveBtn());
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(approveBtn()).toBeTruthy();

    await act(async () => {
      fireEvent.click(approveBtn());
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(new Headers(fetchMock.mock.calls[1][1].headers).get('X-Idempotency-Key')).toBe(
      new Headers(fetchMock.mock.calls[0][1].headers).get('X-Idempotency-Key')
    );
  });

  it('keeps a code-less ambiguous 502 retryable with the same key', async () => {
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce({
        ok: false,
        status: 502,
        text: async () =>
          JSON.stringify({
            statusCode: 502,
            message: 'Bad Gateway',
          }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => '{"id":"post-1"}',
        json: async () => ({ id: 'post-1' }),
      });

    const view = render(<PendingApprovalCard pending={pending} />);
    const approveBtn = () =>
      Array.from(view.container.querySelectorAll('button')).find((b) =>
        /approve|sending/i.test(b.textContent || '')
      )!;
    await act(async () => {
      fireEvent.click(approveBtn());
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(approveBtn()).toBeTruthy();

    await act(async () => {
      fireEvent.click(approveBtn());
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(new Headers(fetchMock.mock.calls[1][1].headers).get('X-Idempotency-Key')).toBe(
      new Headers(fetchMock.mock.calls[0][1].headers).get('X-Idempotency-Key')
    );
  });

  it('makes a replayed 502 confirmation_outcome_failed terminal regardless of status', async () => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 502,
      text: async () =>
        JSON.stringify({
          statusCode: 502,
          code: 'confirmation_outcome_failed',
          message: 'Could not download the file',
        }),
    });

    const view = render(<PendingApprovalCard pending={pending} />);
    const approveBtn = () =>
      Array.from(view.container.querySelectorAll('button')).find((b) =>
        /approve|sending/i.test(b.textContent || '')
      )!;
    await act(async () => {
      fireEvent.click(approveBtn());
    });
    await waitFor(() =>
      expect(view.getByText('Could not download the file')).toBeTruthy()
    );
    expect(
      view.getByText(/Ask the assistant to create a new draft/i)
    ).toBeTruthy();
    expect(
      Array.from(view.container.querySelectorAll('button')).some((b) =>
        /approve/i.test(b.textContent || '')
      )
    ).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(toastShow).toHaveBeenCalledWith('Could not download the file', 'warning');
  });

  it('makes a replayed 409 confirmation_outcome_failed terminal', async () => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 409,
      text: async () =>
        JSON.stringify({
          statusCode: 409,
          code: 'confirmation_outcome_failed',
          message: 'Content pack is busy',
        }),
    });

    const view = render(<PendingApprovalCard pending={pending} />);
    const approveBtn = () =>
      Array.from(view.container.querySelectorAll('button')).find((b) =>
        /approve|sending/i.test(b.textContent || '')
      )!;
    await act(async () => {
      fireEvent.click(approveBtn());
    });
    await waitFor(() =>
      expect(view.getByText('Content pack is busy')).toBeTruthy()
    );
    expect(
      view.getByText(/Ask the assistant to create a new draft/i)
    ).toBeTruthy();
    expect(
      Array.from(view.container.querySelectorAll('button')).some((b) =>
        /approve/i.test(b.textContent || '')
      )
    ).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('makes a 409 idempotency-key conflict terminal and asks for a fresh draft', async () => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 409,
      text: async () =>
        JSON.stringify({
          statusCode: 409,
          code: 'confirmation_idempotency_conflict',
          message:
            'Confirmation was already used with a different idempotency key',
        }),
    });

    const view = render(<PendingApprovalCard pending={pending} />);
    const approveBtn = () =>
      Array.from(view.container.querySelectorAll('button')).find((b) =>
        /approve|sending/i.test(b.textContent || '')
      )!;
    await act(async () => {
      fireEvent.click(approveBtn());
    });
    await waitFor(() =>
      expect(
        view.getByText(
          'Confirmation was already used with a different idempotency key'
        )
      ).toBeTruthy()
    );
    expect(
      view.getByText(/Ask the assistant to create a new draft/i)
    ).toBeTruthy();
    expect(
      Array.from(view.container.querySelectorAll('button')).some((b) =>
        /approve/i.test(b.textContent || '')
      )
    ).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(toastShow).toHaveBeenCalledWith(
      'Confirmation was already used with a different idempotency key',
      'warning'
    );
  });
});

describe('AgentChat CopilotKit transport', () => {
  it('mounts the provider in single-endpoint mode (backend serves POST-only /copilot/agent; no GET /info probe)', () => {
    copilotKitProps.mockClear();
    render(<AgentChat />);
    expect(copilotKitProps).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeUrl: 'http://x/copilot/agent',
        useSingleEndpoint: true,
        credentials: 'include',
        agent: 'postmill',
      })
    );
  });
});

describe('runGenerator saved picture card', () => {
  it('shows a direct View in library link for generated pictures', () => {
    const view = render(
      <ToolCallCard
        name="runGenerator"
        args={{ isPicture: true }}
        status="complete"
        result={{
          content: ['Post with picture'],
          pictureFileIds: ['file-1'],
          filesUrl: '/files?highlight=file-1',
        }}
      />
    );
    const link = view.getByRole('link', { name: /View in library/i });
    expect(link.getAttribute('href')).toBe('/files?highlight=file-1');
  });

  it('finds the Files link inside a delegated specialist result', () => {
    const view = render(
      <ToolCallCard
        name="agent-content"
        args={{}}
        status="complete"
        result={{
          text: 'done',
          subAgentToolResults: [
            {
              toolName: 'runGenerator',
              args: { isPicture: true },
              result: { filesUrl: '/files?highlight=file-2' },
            },
          ],
        }}
      />
    );
    const link = view.getByRole('link', { name: /View in library/i });
    expect(link.getAttribute('href')).toBe('/files?highlight=file-2');
  });

  it('ignores a non-Files URL in the tool result', () => {
    const view = render(
      <ToolCallCard
        name="runGenerator"
        args={{}}
        status="complete"
        result={{ filesUrl: 'https://example.com/phish' }}
      />
    );
    expect(view.queryByRole('link', { name: /View in library/i })).toBeNull();
  });
});
