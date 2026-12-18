import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';

dayjs.extend(utc);

// ── Hook mocks ─────────────────────────────────────────────────────────────
const fetchMock = vi.fn();
const showMock = vi.fn();
const pushMock = vi.fn();
const openModalMock = vi.fn();

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: showMock }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock }),
}));
vi.mock('@postmill-ai/frontend/components/launches/calendar.context', () => ({
  CalendarWeekProvider: ({ children }: any) => children,
  useCalendar: () => ({ integrations: [], reloadCalendarView: vi.fn() }),
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ closeAll: vi.fn(), openModal: openModalMock }),
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ tier: { ai: true, mcp: true } }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, def: string) => def,
}));

import { GeneratorComponent, GeneratorPopup } from './generator';
import { readGeneratorHandoff } from './generator.handoff';

// A ReadableStream-like reader that emits the given NDJSON lines then closes.
function makeReader(lines: string[]) {
  const encoder = new TextEncoder();
  let i = 0;
  return {
    read: vi.fn().mockImplementation(async () => {
      if (i < lines.length) {
        const value = encoder.encode(lines[i]);
        i++;
        return { done: false, value };
      }
      return { done: true, value: undefined };
    }),
  };
}

async function submit() {
  const textbox = screen.getByRole('textbox');
  fireEvent.change(textbox, { target: { value: 'write about anything at all' } });
  const button = await screen.findByRole('button', { name: /generate/i });
  await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false));
  fireEvent.click(button);
}

describe('Generator trigger', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('is a focusable button that opens the Generator', () => {
    render(<GeneratorComponent />);

    const trigger = screen.getByRole('button', { name: 'Generate Posts' });
    expect(trigger).toBeInstanceOf(HTMLButtonElement);
    expect((trigger as HTMLButtonElement).type).toBe('button');

    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);
    expect(openModalMock).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Generate Posts' })
    );
  });
});

describe('Generator wizard (1.3 — no infinite hang on error)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('surfaces a pre-flight 429 budget error as a toast and re-enables the form', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      json: async () => ({ error: 'AI budget exceeded' }),
    });

    render(<GeneratorPopup />);
    await submit();

    await waitFor(() =>
      expect(showMock).toHaveBeenCalledWith('AI budget exceeded', 'warning')
    );
    // Form re-enabled: the submit button is not stuck disabled/loading.
    const button = screen.getByRole('button', { name: /generate/i });
    await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false));
    expect(pushMock).not.toHaveBeenCalled();
  });

  it('maps a typed budget refusal to the friendly cap sentence, not the reason code', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 429,
      text: async () =>
        JSON.stringify({ error: 'BudgetExceeded', message: 'org_budget_exceeded' }),
    });

    render(<GeneratorPopup />);
    await submit();

    await waitFor(() =>
      expect(showMock).toHaveBeenCalledWith(
        "Your organization's AI budget cap has been reached. Adjust it in Settings → AI → LLM Providers.",
        'warning'
      )
    );
    expect(showMock).not.toHaveBeenCalledWith('org_budget_exceeded', 'warning');
  });

  it('maps a legacy bare budget reason code on the message field', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 500,
      text: async () => JSON.stringify({ message: 'org_budget_exceeded' }),
    });

    render(<GeneratorPopup />);
    await submit();

    await waitFor(() =>
      expect(showMock).toHaveBeenCalledWith(
        "Your organization's AI budget cap has been reached. Adjust it in Settings → AI → LLM Providers.",
        'warning'
      )
    );
  });

  it('maps a mid-stream bare budget reason code to the friendly cap sentence', async () => {
    const reader = makeReader(['{"error":"org_budget_exceeded"}\n']);
    fetchMock.mockResolvedValue({ ok: true, body: { getReader: () => reader } });

    render(<GeneratorPopup />);
    await submit();

    await waitFor(() =>
      expect(showMock).toHaveBeenCalledWith(
        "Your organization's AI budget cap has been reached. Adjust it in Settings → AI → LLM Providers.",
        'warning'
      )
    );
    expect(showMock).not.toHaveBeenCalledWith('org_budget_exceeded', 'warning');
  });

  it('surfaces a mid-stream {error} NDJSON line as a toast', async () => {
    const reader = makeReader(['{"error":"boom"}\n']);
    fetchMock.mockResolvedValue({ ok: true, body: { getReader: () => reader } });

    render(<GeneratorPopup />);
    await submit();

    await waitFor(() => expect(showMock).toHaveBeenCalledWith('boom', 'warning'));
    expect(pushMock).not.toHaveBeenCalled();
  });

  it('happy path: streams to completion and navigates without a warning toast', async () => {
    const reader = makeReader([
      '{"name":"post-time","data":{"output":{"content":[{"content":"hello"}],"hook":"H","date":"2026-07-10T09:00:00.000Z"}}}\n',
    ]);
    fetchMock.mockResolvedValue({ ok: true, body: { getReader: () => reader } });

    render(<GeneratorPopup />);
    await submit();

    await waitFor(() => expect(pushMock).toHaveBeenCalled());
    expect(showMock).not.toHaveBeenCalled();
    expect(pushMock.mock.calls[0][0]).toContain('/posts/post?');
  });

  it('carries generated pictures into the composer handoff', async () => {
    const reader = makeReader([
      '{"name":"post-time","data":{"output":{"content":[{"content":"hello","image":{"id":"file-1","name":"gen.png","path":"/uploads/gen.png"}}],"hook":"H","date":"2026-07-10T09:00:00.000Z"}}}\n',
    ]);
    fetchMock.mockResolvedValue({ ok: true, body: { getReader: () => reader } });

    render(<GeneratorPopup />);
    await submit();

    await waitFor(() => expect(pushMock).toHaveBeenCalled());
    const url = new URL(pushMock.mock.calls[0][0], 'https://postmill.test');
    expect(readGeneratorHandoff(url.searchParams.get('handoff'))).toEqual([
      { content: 'H\nhello', imageIds: ['file-1'] },
    ]);
  });

  it('carries every generated thread post, with its picture ids, through session storage', async () => {
    const postContents = Array.from(
      { length: 6 },
      (_, index) => `post-${index}-${'x'.repeat(1500)}`
    );
    const output = {
      content: postContents.map((content, index) => ({
        content,
        ...(index === 0
          ? { image: { id: 'file-1', path: '/uploads/one.png' } }
          : {}),
      })),
      hook: 'H',
      date: '2026-07-10T09:00:00.000Z',
    };
    const reader = makeReader([
      JSON.stringify({ name: 'post-time', data: { output } }) + '\n',
    ]);
    fetchMock.mockResolvedValue({ ok: true, body: { getReader: () => reader } });

    render(<GeneratorPopup />);
    await submit();

    await waitFor(() => expect(pushMock).toHaveBeenCalled());
    const pushed = pushMock.mock.calls[0][0];
    const url = new URL(pushed, 'https://postmill.test');
    expect(pushed.length).toBeLessThan(200);
    expect(url.searchParams.has('content')).toBe(false);
    expect(url.searchParams.has('image')).toBe(false);
    expect(readGeneratorHandoff(url.searchParams.get('handoff'))).toEqual([
      { content: `H\n${postContents[0]}`, imageIds: ['file-1'] },
      { content: postContents[1], imageIds: [] },
      { content: postContents[2], imageIds: [] },
      { content: postContents[3], imageIds: [] },
      { content: postContents[4], imageIds: [] },
      { content: postContents[5], imageIds: [] },
    ]);
  });

  it('falls back to the single post in the URL when session storage is unavailable', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Session storage is unavailable');
    });
    const reader = makeReader([
      '{"name":"post-time","data":{"output":{"content":[{"content":"first","image":{"id":"file-1","path":"/uploads/one.png"}}],"hook":"H","date":"2026-07-10T09:00:00.000Z"}}}\n',
    ]);
    fetchMock.mockResolvedValue({ ok: true, body: { getReader: () => reader } });

    render(<GeneratorPopup />);
    await submit();

    await waitFor(() => expect(pushMock).toHaveBeenCalled());
    const url = new URL(pushMock.mock.calls[0][0], 'https://postmill.test');
    expect(url.searchParams.has('handoff')).toBe(false);
    expect(decodeURIComponent(url.searchParams.get('content')!)).toBe(
      'H\nfirst'
    );
    expect(url.searchParams.get('image')).toBe('file-1');
    expect(showMock).not.toHaveBeenCalled();
  });

  it('keeps the wizard open instead of truncating a multi-post thread when session storage is unavailable', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Session storage is unavailable');
    });
    const reader = makeReader([
      '{"name":"post-time","data":{"output":{"content":[{"content":"first","image":{"id":"file-1","path":"/uploads/one.png"}},{"content":"second"}],"hook":"H","date":"2026-07-10T09:00:00.000Z"}}}\n',
    ]);
    fetchMock.mockResolvedValue({ ok: true, body: { getReader: () => reader } });

    render(<GeneratorPopup />);
    await submit();

    await waitFor(() =>
      expect(showMock).toHaveBeenCalledWith(
        'Your browser blocked saving this generated thread. Allow site storage for this tab, then try again.',
        'warning'
      )
    );
    const button = screen.getByRole('button', { name: /generate/i });
    await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false));
    expect(pushMock).not.toHaveBeenCalled();
    expect(
      (screen.getByRole('textbox') as HTMLTextAreaElement).value
    ).toBe('write about anything at all');
  });
});
