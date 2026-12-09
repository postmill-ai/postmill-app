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
  useT: () => (_key: string, fallback?: string, params?: Record<string, string>) =>
    (fallback || _key).replace(/\{\{(\w+)\}\}/g, (_match, name) => params?.[name] || ''),
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: toastShow }),
}));

vi.mock('swr', () => ({
  useSWRConfig: () => ({ mutate: mutateMock }),
}));

vi.mock('@postmill-ai/frontend/components/settings/brand/use-brands', () => ({
  useBrands: () => ({
    data: [{ id: 'b1', name: 'Acme', enabled: true, isDefault: true, createdAt: '' }],
    isLoading: false,
  }),
}));

vi.mock('@postmill-ai/frontend/components/ui/color-picker', () => ({
  ColorPicker: ({ onChange }: { onChange: (color: string | null) => void }) => (
    <button type="button" onClick={() => onChange(null)}>Default</button>
  ),
}));

vi.mock('@postmill-ai/frontend/components/launches/helpers/date.picker', () => ({
  DatePicker: ({ date, onClear }: any) => (
    <div>
      <span>{date?.format('MMM D, YYYY') || 'Pick date'}</span>
      <button type="button" onClick={onClear}>Clear date</button>
    </div>
  ),
}));

const editing: Campaign = {
  id: 'campaign-1',
  name: 'Launch',
  color: '#e5484d',
  description: 'Description',
  startDate: '2026-12-01T00:00:00.000Z',
  endDate: '2026-12-31T00:00:00.000Z',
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
    for (const button of screen.getAllByRole('button', { name: 'Clear date' })) {
      fireEvent.click(button);
    }
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual(
      expect.objectContaining({
        color: null,
        description: null,
        startDate: null,
        endDate: null,
        brandId: null,
        goals: null,
      }),
    );
  });

  it('awaits campaign list and dashboard revalidation before finishing', async () => {
    let finishRevalidation!: () => void;
    mutateMock.mockReturnValue(new Promise<void>((resolve) => {
      finishRevalidation = resolve;
    }));
    const onDone = vi.fn();
    render(<CreateEditCampaignModal editing={editing} onDone={onDone} />);

    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(mutateMock).toHaveBeenCalledWith('/campaigns'));
    expect(onDone).not.toHaveBeenCalled();

    finishRevalidation();
    await waitFor(() => expect(onDone).toHaveBeenCalledOnce());
    expect(mutateMock).toHaveBeenCalledWith('campaign-dashboard-campaign-1');
  });

  it('reports campaign creation when list revalidation fails', async () => {
    mutateMock.mockRejectedValue(new Error('Revalidation failed'));
    const onDone = vi.fn();
    render(<CreateEditCampaignModal onDone={onDone} />);

    fireEvent.change(screen.getByPlaceholderText('Campaign name'), {
      target: { value: 'Spring launch' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create campaign' }));

    await waitFor(() => expect(onDone).toHaveBeenCalledOnce());
    expect(toastShow).toHaveBeenCalledWith('Campaign created', 'success');
  });

  it('reports campaign updates when list and dashboard revalidation fail', async () => {
    mutateMock.mockRejectedValue(new Error('Revalidation failed'));
    const onDone = vi.fn();
    render(<CreateEditCampaignModal editing={editing} onDone={onDone} />);

    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(onDone).toHaveBeenCalledOnce());
    expect(toastShow).toHaveBeenCalledWith('Campaign updated', 'success');
    expect(mutateMock).toHaveBeenCalledWith('/campaigns');
    expect(mutateMock).toHaveBeenCalledWith('campaign-dashboard-campaign-1');
  });

  it('prefills Client from Brand and saves the brand and explained goals', async () => {
    render(<CreateEditCampaignModal onDone={vi.fn()} />);

    fireEvent.change(screen.getByPlaceholderText('Campaign name'), {
      target: { value: 'Spring launch' },
    });
    fireEvent.change(screen.getByDisplayValue('No brand'), {
      target: { value: 'b1' },
    });
    expect((screen.getByPlaceholderText('Filled from the brand') as HTMLInputElement).value).toBe('Acme');

    fireEvent.click(screen.getByRole('button', { name: '+ Add goal' }));
    fireEvent.change(screen.getByDisplayValue('Views'), {
      target: { value: 'followers' },
    });
    expect(screen.getByText('New followers')).toBeTruthy();
    expect(screen.getByText(/Net follower growth across campaign channels/)).toBeTruthy();
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Target' }), {
      target: { value: '500' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create campaign' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual(
      expect.objectContaining({
        name: 'Spring launch',
        brandId: 'b1',
        client: 'Acme',
        goals: [{ metric: 'followers', target: 500 }],
      }),
    );
  });

  it('renders the always-available footer and responsive scroll layout', () => {
    const { container } = render(<CreateEditCampaignModal onDone={vi.fn()} />);

    expect(screen.getByText('Everything except the name can be changed later.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Create campaign' }) as HTMLButtonElement).disabled).toBe(true);
    expect(container.querySelector('form')?.className).toContain('min-h-0');
    expect(container.querySelector('.sticky.bottom-0')).toBeTruthy();
    expect(container.querySelector('.md\\:grid-cols-2')).toBeTruthy();
  });
});
