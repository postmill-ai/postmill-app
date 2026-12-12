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

const mockCloseAll = vi.fn();
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ closeAll: mockCloseAll }),
}));

const mockShow = vi.fn();
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockShow }),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock('next/image', () => ({
  default: () => null,
}));

import { CustomVariables } from './add.provider.component';

const customFields = [
  { key: 'service', label: 'Service', validation: '/.+/', type: 'text' as const },
];

const submitCredentials = async (integrationId?: string) => {
  const gotoUrl = vi.fn();
  mockFetch.mockResolvedValue({
    ok: true,
    json: () => Promise.resolve({ url: 'state-token' }),
  });

  render(
    <CustomVariables
      identifier="bluesky"
      variables={customFields}
      integrationId={integrationId}
      gotoUrl={gotoUrl}
    />
  );
  fireEvent.change(screen.getByRole('textbox'), {
    target: { value: 'https://bsky.social' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

  await waitFor(() => expect(gotoUrl).toHaveBeenCalled());
  return gotoUrl;
};

describe('CustomVariables', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('threads the integration ID through both reconnect requests', async () => {
    const gotoUrl = await submitCredentials('channel 1');
    const code = btoa(JSON.stringify({ service: 'https://bsky.social' }));

    expect(mockFetch).toHaveBeenCalledWith(
      '/integrations/social/bluesky?refresh=channel%201'
    );
    expect(gotoUrl).toHaveBeenCalledWith(
      `/integrations/social/bluesky?state=state-token&code=${code}&refresh=channel%201`
    );
    expect(mockCloseAll).toHaveBeenCalled();
  });

  it('keeps the ordinary custom-credential connect URLs unchanged', async () => {
    const gotoUrl = await submitCredentials();
    const code = btoa(JSON.stringify({ service: 'https://bsky.social' }));

    expect(mockFetch).toHaveBeenCalledWith('/integrations/social/bluesky');
    expect(gotoUrl).toHaveBeenCalledWith(
      `/integrations/social/bluesky?state=state-token&code=${code}`
    );
  });
});
