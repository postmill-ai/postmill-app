import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CopyCampaignModal } from './copy-campaign.modal';

const { fetchMock, toastShow, closeAll, push } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  toastShow: vi.fn(),
  closeAll: vi.fn(),
  push: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback?: string) => fallback || _key,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: toastShow }),
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ closeAll }),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push }),
}));

describe('CopyCampaignModal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends only one copy request while the first request is pending', async () => {
    let resolveFetch!: (response: unknown) => void;
    fetchMock.mockReturnValue(new Promise((resolve) => {
      resolveFetch = resolve;
    }));
    const onDone = vi.fn();
    render(<CopyCampaignModal campaignId="campaign-1" name="Launch" onDone={onDone} />);

    const button = screen.getByRole('button', { name: 'Copy Campaign' });
    fireEvent.click(button);
    fireEvent.click(button);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((button as HTMLButtonElement).disabled).toBe(true);

    resolveFetch({ ok: true, json: async () => ({ id: 'campaign-2' }) });
    await waitFor(() => expect(onDone).toHaveBeenCalledOnce());
    expect(push).toHaveBeenCalledWith('/campaigns/campaign-2');
  });

  it('allows another copy attempt after a failed request', async () => {
    fetchMock.mockResolvedValue({ ok: false });
    render(<CopyCampaignModal campaignId="campaign-1" name="Launch" onDone={vi.fn()} />);

    const button = screen.getByRole('button', { name: 'Copy Campaign' });
    fireEvent.click(button);
    await waitFor(() => expect(toastShow).toHaveBeenCalledWith('Failed to copy campaign', 'warning'));
    expect((button as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(button);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });
});
