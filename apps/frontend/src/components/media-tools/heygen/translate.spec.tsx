import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Translate } from './translate';

const { fetchMock, showMock } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  showMock: vi.fn(),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_key: string, fallback: string, vars?: Record<string, unknown>) =>
      vars ? fallback.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(vars[k])) : fallback,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: showMock }),
}));

vi.mock('@postmill-ai/react/helpers/use.media.directory', () => ({
  useMediaDirectory: () => ({ set: (path: string) => path }),
}));

let mediaPickerOnSelect: ((item: unknown) => void) | null = null;
vi.mock('@postmill-ai/frontend/components/media-tools/use-media-picker', () => ({
  useMediaPicker: (opts: { onSelect: (item: unknown) => void }) => {
    mediaPickerOnSelect = opts.onSelect;
    return { open: vi.fn(), element: null as null };
  },
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

vi.mock('./use-heygen', () => ({
  useHeygenTranslateLanguages: () => ({
    data: { languages: ['Spanish', 'French'] },
    isLoading: false,
  }),
}));

const BUDGET_ENVELOPE = {
  statusCode: 429,
  error: 'BudgetExceeded',
  message: 'org_budget_exceeded',
};

const budgetResponse = () =>
  ({
    ok: false,
    status: 429,
    clone() {
      return this;
    },
    json: async () => BUDGET_ENVELOPE,
  }) as unknown as Response;

async function pickSourceAndLanguages() {
  render(<Translate onGenerated={vi.fn()} />);
  fireEvent.click(screen.getByText('Pick a source video from Files'));
  mediaPickerOnSelect!({ fileId: 'video-1', url: '/uploads/source.mp4', type: 'video' });
  fireEvent.click(await screen.findByRole('button', { name: 'Spanish' }));
  fireEvent.click(screen.getByRole('button', { name: 'French' }));
  fireEvent.click(screen.getByRole('button', { name: 'Translate → Files' }));
}

describe('HeyGen Translate budget handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mediaPickerOnSelect = null;
  });

  afterEach(cleanup);

  it('reports the actual started count when the cap refuses the rest of a batch', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        jobs: [{ language: 'Spanish', jobId: 'job-1' }],
        refusedLanguages: ['French'],
      }),
    });

    await pickSourceAndLanguages();

    await waitFor(() =>
      expect(showMock).toHaveBeenCalledWith(
        'Started 1 of 2 translations — the AI budget was reached, so 1 language(s) were skipped.',
        'warning',
        '/settings/ai/llm-providers',
        'Open settings'
      )
    );
  });

  it('maps a 429 BudgetExceeded refusal to budget copy and a settings link', async () => {
    fetchMock.mockResolvedValue(budgetResponse());

    await pickSourceAndLanguages();

    await waitFor(() =>
      expect(showMock).toHaveBeenCalledWith(
        'AI budget exceeded — contact your admin to increase limits.',
        'warning',
        '/settings/ai/llm-providers',
        'Open settings'
      )
    );
    expect(showMock).not.toHaveBeenCalledWith(
      'Failed to start the translation',
      'warning'
    );
  });
});
