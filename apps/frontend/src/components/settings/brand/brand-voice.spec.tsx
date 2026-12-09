import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { BrandVoice } from './brand-voice';

const fetchMock = vi.fn();
const toasterShow = vi.fn();

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => fetchMock }));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({ useToaster: () => ({ show: toasterShow }) }));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, params?: Record<string, any>) => {
    const escapeValue = params?.interpolation?.escapeValue !== false;
    return Object.entries(params || {})
      .filter(([key]) => key !== 'interpolation')
      .reduce((text, [key, value]) => text.replaceAll(
        `{{${key}}}`,
        escapeValue ? String(value).replaceAll('&', '&amp;').replaceAll("'", '&#39;').replaceAll('/', '&#x2F;') : String(value),
      ), fallback);
  },
}));
vi.mock('@postmill-ai/react/form/slider', () => ({
  Slider: ({ value }: { value: string }) => <span>{value}</span>,
}));
vi.mock('@postmill-ai/react/form/select', () => ({
  Select: ({ children, value, onChange, name }: any) => (
    <select data-testid={name} value={value} onChange={onChange}>
      {children}
    </select>
  ),
}));

const response = (body: unknown, ok = true) => ({ ok, json: async () => body });

const integrations = (channels: unknown) => response({ integrations: channels });

const renderVoice = () =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}>
      <BrandVoice />
    </SWRConfig>
  );

describe('BrandVoice channel selector', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows the load error with a retry instead of an empty dropdown when the fetch fails', async () => {
    fetchMock.mockResolvedValueOnce(response(undefined, false));

    renderVoice();

    await waitFor(() => expect(screen.getByText('Failed to load channels')).toBeTruthy());
    expect(screen.queryByTestId('channelSelector')).toBeNull();

    fetchMock.mockResolvedValue(integrations([{ id: 'ch-1', name: 'LinkedIn' }]));
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    await waitFor(() => expect(screen.getByTestId('channelSelector')).toBeTruthy());
    expect(screen.queryByText('Failed to load channels')).toBeNull();
    expect(screen.getByRole('option', { name: 'LinkedIn' })).toBeTruthy();
  });

  it('keeps an empty dropdown for a genuine empty response', async () => {
    fetchMock.mockResolvedValue(integrations([]));

    renderVoice();

    await waitFor(() => expect(screen.getByTestId('channelSelector')).toBeTruthy());
    expect(screen.queryByText('Failed to load channels')).toBeNull();
  });

  it('lists the channels on success', async () => {
    fetchMock.mockResolvedValue(integrations([{ id: 'ch-1', name: 'LinkedIn' }]));

    renderVoice();

    await waitFor(() => expect(screen.getByRole('option', { name: 'LinkedIn' })).toBeTruthy());
    expect(screen.queryByText('Failed to load channels')).toBeNull();
  });
});
