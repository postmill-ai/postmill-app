import { describe, it, expect, vi, beforeEach } from 'vitest';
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

  it('carries generated pictures into the composer navigation', async () => {
    const reader = makeReader([
      '{"name":"post-time","data":{"output":{"content":[{"content":"hello","image":{"id":"file-1","name":"gen.png","path":"/uploads/gen.png"}}],"hook":"H","date":"2026-07-10T09:00:00.000Z"}}}\n',
    ]);
    fetchMock.mockResolvedValue({ ok: true, body: { getReader: () => reader } });

    render(<GeneratorPopup />);
    await submit();

    await waitFor(() => expect(pushMock).toHaveBeenCalled());
    const url = new URL(pushMock.mock.calls[0][0], 'https://postmill.test');
    expect(url.searchParams.get('content')).toBe(
      encodeURIComponent('H\nhello')
    );
    expect(url.searchParams.get('image')).toBe('file-1');
  });
});
