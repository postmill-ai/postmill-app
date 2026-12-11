import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const mocks = {
  fetch: vi.fn(),
  push: vi.fn(),
  closeAll: vi.fn(),
  toast: vi.fn(),
};

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string, options?: { count?: number }) =>
    options?.count === undefined
      ? fallback
      : fallback.replace('{{count}}', String(options.count)),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ closeAll: mocks.closeAll }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mocks.toast }),
}));

import { CopyCampaignModal } from './copy-campaign.modal';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('CopyCampaignModal', () => {
  it('warns when drafts were copied without media that no longer exists', async () => {
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'copy-1', draftsCopiedWithoutMedia: 2 }),
    });

    render(
      <CopyCampaignModal
        campaignId="campaign-1"
        name="Launch"
        onDone={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Copy Campaign' }));

    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith(
        '2 drafts were copied without images that no longer exist',
        'warning'
      )
    );
    expect(mocks.toast).toHaveBeenCalledWith('Campaign copied', 'success');
    expect(mocks.push).toHaveBeenCalledWith('/campaigns/copy-1');
    expect(mocks.closeAll).toHaveBeenCalled();
  });

  it('reports drafts that could not be copied before the missing-media warning', async () => {
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        id: 'copy-1',
        draftsCopiedWithoutMedia: 1,
        draftsFailedToCopy: 2,
      }),
    });

    render(
      <CopyCampaignModal
        campaignId="campaign-1"
        name="Launch"
        onDone={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Copy Campaign' }));

    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith(
        '2 drafts could not be copied. 1 drafts were copied without images that no longer exist',
        'warning'
      )
    );
  });

  it('does not warn when every draft kept its media', async () => {
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'copy-1', draftsCopiedWithoutMedia: 0 }),
    });

    render(
      <CopyCampaignModal
        campaignId="campaign-1"
        name="Launch"
        onDone={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Copy Campaign' }));

    await waitFor(() =>
      expect(mocks.push).toHaveBeenCalledWith('/campaigns/copy-1')
    );
    expect(mocks.toast).not.toHaveBeenCalledWith(
      expect.stringContaining('copied without images'),
      'warning'
    );
  });
});
