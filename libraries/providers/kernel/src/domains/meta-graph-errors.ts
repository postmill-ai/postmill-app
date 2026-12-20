/**
 * True when a Meta Graph API response reports an OAuth token failure.
 *
 * Graph returns an expired, revoked, or unparsable token as HTTP 400 with
 * `error.code === 190` (`OAuthException`) and a message that varies by failure:
 * "Error validating access token", "Invalid OAuth access token - Cannot parse
 * access token", "Session has expired", and so on. Matching only the first
 * message leaves the channel connected while every scheduled post fails, so
 * the code is the reliable signal.
 */
export function isMetaGraphTokenError(body: string): boolean {
  if (!body) {
    return false;
  }

  // Legacy text match kept as a fallback for non-JSON bodies.
  if (body.includes('Error validating access token')) {
    return true;
  }

  try {
    const parsed = JSON.parse(body);
    return Number(parsed?.error?.code) === 190;
  } catch {
    return false;
  }
}
