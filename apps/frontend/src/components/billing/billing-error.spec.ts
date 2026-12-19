import { billingErrorMessage } from './billing-error';

const t = (key: string, fallback: string) => `${key}:${fallback}`;

describe('billingErrorMessage', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
  });

  it('falls back to the translated generic text and logs the server message', () => {
    expect(
      billingErrorMessage(t, { message: 'No payment provider is configured' }, 'change_plan_failed', 'Failed to change plan')
    ).toBe('change_plan_failed:Failed to change plan');
    expect(warn).toHaveBeenCalledWith(
      '[billing] request failed (UNKNOWN): No payment provider is configured'
    );
  });

  it('maps a stable server code to its translated copy instead of the generic text', () => {
    expect(
      billingErrorMessage(
        t,
        { code: 'PAYMENTS_UNSUPPORTED', message: 'stripe does not support upsertAddon' },
        'addon_update_failed',
        'Failed to update add-on'
      )
    ).toBe(
      "billing_error_unsupported:This action isn't available with your payment provider"
    );
  });

  it('logs array messages (class-validator) instead of showing them', () => {
    expect(
      billingErrorMessage(t, { message: ['tier must be a valid enum value'] }, 'change_plan_failed', 'Failed to change plan')
    ).toBe('change_plan_failed:Failed to change plan');
    expect(warn).toHaveBeenCalledWith(
      '[billing] request failed (UNKNOWN): tier must be a valid enum value'
    );
  });

  it('handles a missing or non-string message without logging', () => {
    expect(billingErrorMessage(t, {}, 'cancel_failed', 'Failed to update cancellation')).toBe(
      'cancel_failed:Failed to update cancellation'
    );
    expect(billingErrorMessage(t, null, 'cancel_failed', 'Failed to update cancellation')).toBe(
      'cancel_failed:Failed to update cancellation'
    );
    expect(warn).not.toHaveBeenCalled();
  });
});
