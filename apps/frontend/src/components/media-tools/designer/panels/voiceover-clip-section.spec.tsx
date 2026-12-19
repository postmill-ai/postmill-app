import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VideoClip } from '../designer.store';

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
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));
vi.mock('../use-media-voices', () => ({
  useMediaVoices: () => ({ data: [{ id: 'voice-1', label: 'Ava' }], isLoading: false }),
}));

import { VoiceoverClipSection } from './voiceover-clip-section';

afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  showMock.mockReset();
});

const renderSection = () =>
  render(
    <VoiceoverClipSection
      store={{ getState: () => ({}), setState: vi.fn(), subscribe: vi.fn() } as never}
      outputIndex={0}
      trackId="track-1"
      clipId="clip-1"
      clip={
        {
          id: 'clip-1',
          voiceover: { script: 'Hello', voice: 'voice-1' },
        } as unknown as VideoClip
      }
    />
  );

describe('VoiceoverClipSection budget refusals', () => {
  it('toasts localized budget copy with a settings link on 429 BudgetExceeded', async () => {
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
    } as unknown as Response);

    renderSection();
    fireEvent.click(screen.getByRole('button', { name: 'Regenerate voiceover' }));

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
