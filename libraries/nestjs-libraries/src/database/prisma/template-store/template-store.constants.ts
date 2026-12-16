/**
 * Stable signature of the failure written when a queued submission is never
 * claimed by the Inngest handler. The cleanup path preserves `errorMessage`,
 * so this prefix is also how a later repair can recover the lost error code.
 */
export const TEMPLATE_STORE_HANDLER_UNAVAILABLE_PREFIX =
  'The submission never started processing.';

export const TEMPLATE_STORE_HANDLER_UNAVAILABLE_CODE = 'handler_unavailable';

export const TEMPLATE_STORE_HANDLER_UNAVAILABLE_MESSAGE =
  `${TEMPLATE_STORE_HANDLER_UNAVAILABLE_PREFIX} The connected Inngest app may not ` +
  'have the template-store handler registered, or its queue may be busy; re-sync it, then resume this submission.';
