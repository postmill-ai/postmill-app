import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const mockFetchFn = vi.fn();
const mockToasterShow = vi.fn();
const mockT = vi.fn((_key: string, fallback?: string) => fallback ?? _key);

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetchFn,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockToasterShow }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => mockT,
}));

vi.mock('copy-to-clipboard', () => ({ default: vi.fn() }));

import { TelegramProvider } from './telegram.provider';

const CONFLICT_MESSAGE =
  'This bot already receives chat messages in another workspace or deployment. Telegram allows a bot to either receive chat updates or post to a channel, not both. Create a separate bot with @BotFather for this channel.';

describe('Telegram web3 connect provider', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('stops polling and shows the conflict message when the bot already has a webhook', async () => {
    // First call is the on-mount identity fetch; the connect poll gets the 409.
    mockFetchFn
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ bot: { username: 'pm_bot' } }),
      })
      .mockResolvedValueOnce({
        ok: false,
        json: async () => ({ code: 'telegram_webhook_conflict' }),
      });

    render(<TelegramProvider onComplete={vi.fn()} nonce="n1" />);
    await screen.findByText('@pm_bot');
    fireEvent.click(screen.getByText('Connect Telegram'));

    await waitFor(() =>
      expect(mockToasterShow).toHaveBeenCalledWith(CONFLICT_MESSAGE, 'warning')
    );
    // Back to the first step, not stuck in the polling view.
    expect(screen.getByText('Connect Telegram')).toBeTruthy();
    // One mount fetch + exactly one poll — the loop stopped.
    expect(mockFetchFn).toHaveBeenCalledTimes(2);
  });
});
