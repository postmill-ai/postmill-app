export interface AuthUserInfo {
  // Optional: providers whose identity can lack an email (e.g. Apple with a
  // hidden relay address) leave it undefined; AuthService.checkExists then
  // flags the registration flow to re-prompt for one (emailRequired).
  email?: string;
  // True only when the provider itself asserts that it verified this address
  // (e.g. Google's verified_email, GitHub's emails[].verified, Apple's
  // email_verified). Never set it for a synthetic placeholder or an address
  // the user typed to fill an email-less provider.
  emailVerified?: boolean;
  id: string;
  picture?: string | null;
  name?: string | null;
}

export interface AuthCapability {
  generateLink(query?: unknown): Promise<string> | string;
  // `state` is the OAuth state echoed back by the provider's callback —
  // adapters that bind per-attempt secrets to it (X: PKCE verifier) need it.
  getToken(code: string, redirectUri?: string, state?: string): Promise<string>;
  getUser(providerToken: string): Promise<AuthUserInfo | false> | false;
  /**
   * Optional: atomically consume the one-time credential behind
   * `providerToken`. `AuthService.checkExists` calls this before it issues a
   * session or a login ticket, so a payload that authenticated once can never
   * authenticate again. Adapters that mint single-use challenges (Wallet)
   * implement it and throw when the credential is missing, expired, or already
   * consumed.
   * Adapters whose provider token is reusable (OAuth access tokens) omit it.
   */
  consumeToken?(providerToken: string): Promise<void>;
  /**
   * Optional post-registration hook. `loginTicket` is the Postmill-signed
   * single-use login ticket, NOT a provider access token — the raw provider
   * credential never leaves `AuthService.checkExists`. Put any provider data
   * this hook needs on the ticket when it is minted.
   */
  postRegistration?(loginTicket: string, orgId: string): Promise<void>;
}
