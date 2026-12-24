import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TalkingPhoto } from './talking-photo';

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

vi.mock('@postmill-ai/react/helpers/use.media.directory', () => ({
  useMediaDirectory: () => ({ set: (path: string) => path }),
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

const voices = [{
  voiceId: 'voice-1',
  name: 'Ava',
  language: 'English',
  gender: 'Female',
  previewAudio: null as null,
  supportPause: false,
  emotionSupport: false,
}];

async function generate() {
  render(<TalkingPhoto voices={voices} onGenerated={vi.fn()} />);
  fireEvent.click(screen.getByText('Pick a photo from Files'));
  act(() => {
    mediaPickerOnSelect!({ fileId: 'photo-1', url: '/uploads/portrait.gif', type: 'image' });
  });
  fireEvent.click(await screen.findByText('Change photo'));

  fireEvent.click(screen.getByText('Pick a voice'));
  render(<>{modalChildren}</>);
  fireEvent.click(await screen.findByRole('button', { name: 'Use' }));
  fireEvent.change(screen.getByPlaceholderText('What should the photo say?'), { target: { value: 'Hello' } });
  fireEvent.click(screen.getByRole('button', { name: 'Generate talking photo → Files' }));
}

describe('TalkingPhoto', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    modalChildren = null;
    mediaPickerOnSelect = null;
  });

  afterEach(cleanup);

  it('shows the server reason when HeyGen rejects a portrait', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      json: async () => ({ message: 'HeyGen Talking Photo supports PNG and JPEG images; convert the portrait before uploading' }),
    });

    await generate();

    await waitFor(() => expect(showMock).toHaveBeenCalledWith(
      'HeyGen Talking Photo supports PNG and JPEG images; convert the portrait before uploading',
      'warning',
    ));
  });

  it('keeps the generic failure text when the response has no usable message', async () => {
    fetchMock.mockResolvedValue({ ok: false, json: async () => ({}) });

    await generate();

    await waitFor(() => expect(showMock).toHaveBeenCalledWith('Failed to start the render', 'warning'));
  });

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
    expect(showMock).not.toHaveBeenCalledWith('org_budget_exceeded', 'warning');
  });
});
