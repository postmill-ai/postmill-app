import { AuthService } from '@postmill-ai/helpers/auth/auth.service';

/**
 * Before v1.7 the Skool extension cookie refresh stored the session-cookie JSON
 * as a signed (unencrypted) JWT in `Integration.customInstanceDetails` instead
 * of encrypting it with `AuthService.fixedEncryption`. The provider reads that
 * column with `fixedDecryption`, so those rows stay unusable until something
 * rewrites them — the extension's next daily refresh used to be the only path.
 *
 * Recover such a row without the extension: verify the signature (accepting an
 * expired token; the value only has to prove it was minted by this deployment)
 * and return the cookie JSON in the shape the encrypted column now holds.
 */
export function recoverLegacySkoolCookieJson(
  stored?: string | null
): string | null {
  if (!stored || stored.startsWith('v2:')) {
    return null;
  }

  const payload = AuthService.recoverLegacySignedJWT(stored);
  if (!payload) {
    return null;
  }

  const clientId = payload.client_id;
  const authToken = payload.auth_token;
  if (
    typeof clientId !== 'string' ||
    !clientId.trim() ||
    typeof authToken !== 'string' ||
    !authToken.trim()
  ) {
    return null;
  }

  // Keep only the cookies Skool needs; the JWT's iat/exp claims (and anything
  // else an old payload happened to carry) do not belong in the credential.
  return JSON.stringify({ client_id: clientId, auth_token: authToken });
}
