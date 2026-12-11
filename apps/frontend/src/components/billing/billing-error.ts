type Translate = (key: string, fallback: string) => string;

interface BillingErrorBody {
  code?: unknown;
  message?: unknown;
}

/** Nest error messages are English-only; flatten the class-validator array form too. */
const serverMessage = (body: BillingErrorBody | null | undefined): string => {
  const message = body?.message;
  if (typeof message === 'string') {
    return message;
  }
  if (Array.isArray(message)) {
    return message.filter((part): part is string => typeof part === 'string').join('; ');
  }
  return '';
};

/**
 * Toast copy for a failed billing mutation.
 *
 * The API's `message` is English-only (Nest exception text), so it is logged for
 * support and never shown to the user. A stable server `code` selects more
 * specific translated copy when we know it; everything else uses the caller's
 * translated generic text.
 */
export function billingErrorMessage(
  t: Translate,
  body: BillingErrorBody | null | undefined,
  fallbackKey: string,
  fallback: string
): string {
  const message = serverMessage(body);
  if (message) {
    const code = typeof body?.code === 'string' ? body.code : 'UNKNOWN';
    console.warn(`[billing] request failed (${code}): ${message}`);
  }
  switch (body?.code) {
    case 'PAYMENTS_UNSUPPORTED':
      return t(
        'billing_error_unsupported',
        "This action isn't available with your payment provider"
      );
    default:
      return t(fallbackKey, fallback);
  }
}
