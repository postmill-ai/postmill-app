import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

const mockFetch = vi.fn();
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));

vi.mock('@postmill-ai/helpers/utils/timer', () => ({
  timer: () => Promise.resolve(),
}));

const mockShow = vi.fn();
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockShow }),
}));

import { MoltbookProvider } from './moltbook.provider';

describe('MoltbookProvider', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('never sends the agent API key in a URL', async () => {
    const onComplete = vi.fn();
    mockFetch.mockImplementation(async (url: string) => {
      if (url === '/integrations/moltbook/register') {
        return {
          ok: true,
          json: () =>
            Promise.resolve({
              apiKey: 'agent-api-key',
              claimUrl: 'https://www.moltbook.com/claim/abc',
            }),
        };
      }

      if (url === '/integrations/moltbook/status') {
        return { ok: true, json: () => Promise.resolve({ claimed: true }) };
      }

      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<MoltbookProvider onComplete={onComplete} nonce="state-token" />);

    fireEvent.change(screen.getAllByRole('textbox')[0], {
      target: { value: 'MyAgent' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Register Agent' }));

    await waitFor(() =>
      expect(onComplete).toHaveBeenCalledWith('agent-api-key', 'state-token')
    );

    expect(mockFetch).toHaveBeenCalledWith('/integrations/moltbook/register', {
      method: 'POST',
      body: JSON.stringify({
        name: 'MyAgent',
        description: 'Postmill social media scheduler',
      }),
    });
    expect(mockFetch).toHaveBeenCalledWith('/integrations/moltbook/status', {
      method: 'POST',
      body: JSON.stringify({ apiKey: 'agent-api-key' }),
    });

    for (const [url] of mockFetch.mock.calls) {
      expect(String(url)).not.toContain('agent-api-key');
    }
  });
});
