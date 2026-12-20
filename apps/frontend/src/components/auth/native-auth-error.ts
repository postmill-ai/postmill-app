/**
 * The native auth fallback only ever redirects with a fixed error code. Render
 * a translated message for a known code and ignore anything else, so a crafted
 * `?error=` link can never put arbitrary text on the sign-in or sign-up page.
 */
const NATIVE_AUTH_ERROR_MESSAGES: Record<
  string,
  { key: string; fallback: string }
> = {
  credentials: {
    key: 'native_auth_error_credentials',
    fallback: 'Invalid email or password. Please try again.',
  },
  registration: {
    key: 'native_auth_error_registration',
    fallback:
      "We couldn't create your account. Please check your details and try again.",
  },
  throttled: {
    key: 'native_auth_error_throttled',
    fallback: 'Too many attempts. Please wait a moment and try again.',
  },
  unavailable: {
    key: 'native_auth_error_unavailable',
    fallback:
      'The authentication service is temporarily unavailable. Please try again.',
  },
};

export const nativeAuthErrorMessage = (
  code?: string,
): { key: string; fallback: string } | undefined =>
  code && Object.prototype.hasOwnProperty.call(NATIVE_AUTH_ERROR_MESSAGES, code)
    ? NATIVE_AUTH_ERROR_MESSAGES[code]
    : undefined;
