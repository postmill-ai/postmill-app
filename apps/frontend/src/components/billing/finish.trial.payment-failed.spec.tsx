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

const FAILED_MESSAGE =
  'We could not charge your credit card, please update your payment method';
const CHARGED_MESSAGE =
  'You trial has been successfully finished and you have been charged.';

async function expectFailedCharge() {
  expect(await screen.findByText(FAILED_MESSAGE)).toBeTruthy();
  expect(screen.queryByText(CHARGED_MESSAGE)).toBeNull();
  await waitFor(() =>
    expect(mockFetch).toHaveBeenCalledWith('/billing/is-trial-finished')
  );
}

async function expectCharged() {
  expect(await screen.findByText(CHARGED_MESSAGE)).toBeTruthy();
  expect(screen.queryByText(FAILED_MESSAGE)).toBeNull();
}

describe('FinishTrial payment outcome', () => {
  it('reports a failed charge for an active dunning grace marker', async () => {
    renderTrial({ finished: true, paymentFailed: true });

    await expectFailedCharge();
  });

  it('keeps reporting a failed charge after the dunning grace marker lapses', async () => {
    // The API keeps returning paymentFailed:true for a surviving marker even
    // when its timestamp has passed; the dialog must retain the failure copy.
    renderTrial({ finished: true, paymentFailed: true });

    await expectFailedCharge();
  });

  it('shows the charged message after recovery clears the grace marker', async () => {
    renderTrial({ finished: true, paymentFailed: false });

    await expectCharged();
  });
});
