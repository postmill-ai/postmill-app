import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen, fireEvent, waitFor, act } from '@testing-library/react';

const toasterShow = vi.hoisted(() => vi.fn());
const pickerState = vi.hoisted(() => ({
  options: undefined as
    | { onSelect?: (item: Record<string, unknown>) => void }
    | undefined,
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string) => fallback || key,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: toasterShow }),
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: vi.fn() }),
}));

vi.mock('@postmill-ai/frontend/components/media-tools/use-media-picker', () => ({
  useMediaPicker: (options: { onSelect?: (item: Record<string, unknown>) => void }) => {
    pickerState.options = options;
    return { open: vi.fn(), element: null };
  },
}));

const fetchMock = vi.fn();
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

import { DeepgramPanel } from './deepgram-panel';

// A 429 is also the throttler's status: only the body tag identifies a budget
// refusal, and its raw envelope must never reach the toast.
const budgetResponse = {
  ok: false,
  status: 429,
  json: async () => ({
    statusCode: 429,
    error: 'BudgetExceeded',
    message: 'org_budget_exceeded',
  }),
  text: async () =>
    JSON.stringify({
      statusCode: 429,
      error: 'BudgetExceeded',
      message: 'org_budget_exceeded',
    }),
} as unknown as Response;

const forbiddenResponse = {
  ok: false,
  status: 403,
  json: async () => ({
    statusCode: 403,
    error: 'Forbidden',
    message: 'File is too large to transcribe (max 250 MB).',
  }),
  text: async () =>
    JSON.stringify({
      statusCode: 403,
      error: 'Forbidden',
      message: 'File is too large to transcribe (max 250 MB).',
    }),
} as unknown as Response;

const pickSource = () => {
  act(() => {
    pickerState.options?.onSelect?.({
      fileId: 'file-1',
      url: 'https://cdn.example.com/interview.mp3',
      type: 'audio',
      width: 0,
      height: 0,
    });
  });
};

const transcribe = async () => {
  pickSource();
  fireEvent.click(screen.getByRole('button', { name: 'Transcribe' }));
};

beforeEach(() => {
  toasterShow.mockReset();
  fetchMock.mockReset();
});

afterEach(() => {
  cleanup();
});

describe('DeepgramPanel budget refusal', () => {
  it('shows the localized AI-budget copy with a settings link and never the raw envelope', async () => {
    fetchMock.mockResolvedValue(budgetResponse);

    render(<DeepgramPanel onGenerated={vi.fn()} />);
    await transcribe();

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(
      'AI budget exceeded — contact your admin to increase limits.'
    );
    expect(alert.textContent).not.toContain('org_budget_exceeded');
    expect(alert.textContent).not.toContain('BudgetExceeded');
    expect(screen.getByRole('link', { name: 'Open settings' }).getAttribute('href')).toBe(
      '/settings/ai/llm-providers'
    );
    expect(toasterShow).not.toHaveBeenCalled();
  });

  it('keeps a plain transcription-failed toast for a non-budget failure', async () => {
    fetchMock.mockResolvedValue(forbiddenResponse);

    render(<DeepgramPanel onGenerated={vi.fn()} />);
    await transcribe();

    await waitFor(() => {
      expect(toasterShow).toHaveBeenCalledWith('Transcription failed', 'warning');
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(toasterShow).not.toHaveBeenCalledWith(
      expect.stringContaining('max 250 MB'),
      expect.anything()
    );
    expect(toasterShow).not.toHaveBeenCalledWith(
      expect.stringContaining('statusCode'),
      expect.anything()
    );
  });

  it('transcribes and clears a previous budget refusal on the next attempt', async () => {
    fetchMock
      .mockResolvedValueOnce(budgetResponse)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          text: 'Hello world',
          words: [{ word: 'Hello', start: 0, end: 0.4 }],
          segments: [{ start: 0, end: 0.4, text: 'Hello world' }],
        }),
      } as unknown as Response);

    render(<DeepgramPanel onGenerated={vi.fn()} />);
    await transcribe();
    expect(await screen.findByRole('alert')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Transcribe' }));

    await waitFor(() => {
      expect((screen.getByLabelText('Transcript') as HTMLTextAreaElement).value).toBe(
        'Hello world'
      );
    });
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
