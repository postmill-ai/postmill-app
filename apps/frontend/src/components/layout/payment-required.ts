'use client';

/**
 * 402 Payment Required is surfaced once, app-wide, by `LayoutContext.afterRequest`
 * (the payment dialog plus "Move to billing"). Code downstream of that response must
 * not repeat the prompt: an export loop posts one render per output and an SWR loader
 * retries a paywalled GET. Both used to re-enter the handler once per pass.
 *
 * SWR loaders throw a `PaymentRequiredError` for a 402 so the app-wide
 * `shouldRetryOnError` policy can skip the retry budget. Do not display this error's
 * message: the dialog already told the user what happened.
 */
export const PAYMENT_REQUIRED_STATUS = 402;

export class PaymentRequiredError extends Error {
  readonly status = PAYMENT_REQUIRED_STATUS;

  constructor(message: string) {
    super(message);
    this.name = 'PaymentRequiredError';
  }
}

/**
 * True for our own 402 error and for any loader that tagged an error with
 * `status = 402` (existing pattern in `useCampaignDashboard`).
 */
export const isPaymentRequiredError = (error: unknown): boolean => {
  if (error instanceof PaymentRequiredError) return true;
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { status?: unknown }).status === PAYMENT_REQUIRED_STATUS
  );
};
