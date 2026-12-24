import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Voiceover } from './voiceover';

const { fetchMock, showMock } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  showMock: vi.fn(),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: showMock }),
}));

let modalChildren: React.ReactNode = null;
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({
    openModal: vi.fn((params: { children?: React.ReactNode }) => {
      modalChildren = params.children ?? null;
    }),
    closeCurrent: vi.fn(),
  }),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

const voices = [
  {
    voiceId: 'voice-1',
    name: 'Ava',
    language: 'English',
    gender: 'Female',
    previewAudio: null as null,
    supportPause: false,
    emotionSupport: false,
  },
];

async function generate() {
  render(<Voiceover voices={voices} onGenerated={vi.fn()} />);
  fireEvent.click(screen.getByText('Pick a voice'));
  render(<>{modalChildren}</>);
  fireEvent.click(await screen.findByRole('button', { name: 'Use' }));
  fireEvent.change(screen.getByPlaceholderText('Type the script to read aloud…'), {
    target: { value: 'Hello' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Generate voiceover → Files' }));
}

describe('HeyGen Voiceover budget handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    modalChildren = null;
  });

  afterEach(cleanup);

  it('names the AI budget and links to AI settings on a 429 BudgetExceeded refusal', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 429,
      clone() {
        return this;
      },
      json: async () => ({
        statusCode: 429,
        error: 'BudgetExceeded',
        message: 'org_budget_exceeded',
      }),
    });

    await generate();

    await waitFor(() =>
      expect(showMock).toHaveBeenCalledWith(
        'AI budget exceeded — contact your admin to increase limits.',
        'warning',
        '/settings/ai/llm-providers',
        'Open settings'
      )
    );
    expect(showMock).not.toHaveBeenCalledWith(
      'Failed to start the voiceover',
      'warning'
    );
  });
});
