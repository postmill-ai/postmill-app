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
    return { open: vi.fn(), element: null as null };
  },
}));

const fetchMock = vi.fn();
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

import { DeepgramPanel } from './deepgram-panel';

const jsonResponse = (status: number, body: unknown) =>
  ({
    ok: false,
    status,
    json: async () => body,
    clone: () => ({ json: async () => body }),
  }) as unknown as Response;

// A 429 is also the throttler's status: only the body tag identifies a budget
// refusal, and its raw envelope must never reach the toast.
const budgetResponse = jsonResponse(429, {
  statusCode: 429,
  error: 'BudgetExceeded',
  message: 'org_budget_exceeded',
});

const forbiddenResponse = jsonResponse(403, {
  statusCode: 403,
  error: 'Forbidden',
  message: 'File is too large to transcribe (max 250 MB).',
});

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

    render(<DeepgramPanel provider="deepgram" onGenerated={vi.fn()} />);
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

  it('surfaces an actionable non-budget reason without exposing the raw envelope', async () => {
    fetchMock.mockResolvedValue(forbiddenResponse);

    render(<DeepgramPanel provider="deepgram" onGenerated={vi.fn()} />);
    await transcribe();

    await waitFor(() => {
      expect(toasterShow).toHaveBeenCalledWith(
        'File is too large to transcribe (max 250 MB).',
        'warning'
      );
    });
    expect(toasterShow).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(toasterShow).not.toHaveBeenCalledWith(
      expect.stringContaining('statusCode'),
      expect.anything()
    );
    expect(toasterShow).not.toHaveBeenCalledWith(
      expect.stringContaining('"error"'),
      expect.anything()
    );
  });

  it('falls back to the generic toast when a non-budget failure has no usable reason', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(500, {
        statusCode: 500,
        error: 'Internal Server Error',
        message: 'Internal Server Error',
      })
    );

    render(<DeepgramPanel provider="deepgram" onGenerated={vi.fn()} />);
    await transcribe();

    await waitFor(() => {
      expect(toasterShow).toHaveBeenCalledWith('Transcription failed', 'warning');
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(toasterShow).not.toHaveBeenCalledWith(
      expect.stringContaining('Internal Server Error'),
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

    render(<DeepgramPanel provider="deepgram" onGenerated={vi.fn()} />);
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
