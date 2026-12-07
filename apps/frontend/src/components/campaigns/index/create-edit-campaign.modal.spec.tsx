import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CreateEditCampaignModal } from './create-edit-campaign.modal';
import type { Campaign } from '../campaign-types';

const { fetchMock, mutateMock, toastShow } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  mutateMock: vi.fn(),
  toastShow: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback || key,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: toastShow }),
}));

vi.mock('swr', () => ({
  useSWRConfig: () => ({ mutate: mutateMock }),
}));

vi.mock('@postmill-ai/frontend/components/ui/color-picker', () => ({
  ColorPicker: ({ onChange }: { onChange: (color: string | null) => void }) => (
    <button type="button" onClick={() => onChange(null)}>Default</button>
  ),
}));

const editing: Campaign = {
  id: 'campaign-1',
  name: 'Launch',
  color: '#e5484d',
  description: 'Description',
  startDate: '2026-12-01T12:00:00.000Z',
  endDate: '2026-12-31T12:00:00.000Z',
  archived: false,
  utmEnabled: false,
  client: '',
  project: '',
  tags: [],
  goals: [],
  createdAt: '2026-11-01T00:00:00.000Z',
};

describe('CreateEditCampaignModal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockResolvedValue({ ok: true });
    mutateMock.mockResolvedValue(undefined);
  });

  it('sends null for cleared fields on edit', async () => {
    render(<CreateEditCampaignModal editing={editing} onDone={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Default' }));
    fireEvent.change(screen.getByPlaceholderText('Optional description'), {
      target: { value: '' },
    });
    fireEvent.change(screen.getByDisplayValue('2026-12-01'), {
      target: { value: '' },
    });
    fireEvent.change(screen.getByDisplayValue('2026-12-31'), {
      target: { value: '' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual(
      expect.objectContaining({
        color: null,
        description: null,
        startDate: null,
        endDate: null,
        goals: null,
      }),
    );
  });

  it('awaits campaign list revalidation before finishing', async () => {
    let finishRevalidation!: () => void;
    mutateMock.mockReturnValue(new Promise<void>((resolve) => {
      finishRevalidation = resolve;
    }));
    const onDone = vi.fn();
    render(<CreateEditCampaignModal editing={editing} onDone={onDone} />);

    fireEvent.click(screen.getByRole('button', { name: 'Update' }));
    await waitFor(() => expect(mutateMock).toHaveBeenCalledWith('/campaigns'));
    expect(onDone).not.toHaveBeenCalled();

    finishRevalidation();
    await waitFor(() => expect(onDone).toHaveBeenCalledOnce());
  });
});
