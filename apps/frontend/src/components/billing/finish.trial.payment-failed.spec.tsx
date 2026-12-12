import { render, screen, waitFor } from '@testing-library/react';
import { FinishTrial } from './finish.trial';

const { mockFetch } = vi.hoisted(() => ({ mockFetch: vi.fn() }));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

const response = (body: unknown) => ({
  ok: true,
  json: vi.fn().mockResolvedValue(body),
});

const renderTrial = (body: Record<string, unknown>) => {
  mockFetch.mockImplementation(async (url: string) =>
    url === '/billing/finish-trial'
      ? response({ finish: true })
      : response(body)
  );
  render(<FinishTrial close={vi.fn()} />);
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('FinishTrial payment outcome', () => {
  it('reports a failed charge instead of telling the customer they were charged', async () => {
    renderTrial({ finished: true, paymentFailed: true });

    expect(
      await screen.findByText(
        'We could not charge your credit card, please update your payment method'
      )
    ).toBeTruthy();
    expect(
      screen.queryByText(
        'You trial has been successfully finished and you have been charged.'
      )
    ).toBeNull();
    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith('/billing/is-trial-finished')
    );
  });

  it('shows the charged message when the payment succeeded', async () => {
    renderTrial({ finished: true, paymentFailed: false });

    expect(
      await screen.findByText(
        'You trial has been successfully finished and you have been charged.'
      )
    ).toBeTruthy();
    expect(
      screen.queryByText(
        'We could not charge your credit card, please update your payment method'
      )
    ).toBeNull();
  });
});
