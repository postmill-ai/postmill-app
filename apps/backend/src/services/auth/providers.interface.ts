import { Injectable } from '@nestjs/common';

export abstract class AuthProviderAbstract {
  abstract generateLink(query?: any): Promise<string> | string;
  abstract getToken(
    code: string,
    redirectUri?: string,
    state?: string
  ): Promise<string>;
  abstract getUser(
    providerToken: string
  ): Promise<{
    // Optional: providers whose identity can lack an email (e.g. Apple with a
    // hidden relay address) leave it undefined — the registration flow then
    // re-prompts the user for one (emailRequired).
    email?: string;
    // True only when the provider itself asserts the address is verified.
    emailVerified?: boolean;
    id: string;
    picture?: string | null;
    name?: string | null;
  }> | false;
  // Receives the Postmill-signed login ticket, not the provider access token.
  async postRegistration(
    loginTicket: string,
    orgId: string
  ): Promise<void> {}

  // Optional: most provider tokens (OAuth access tokens) are reusable. A
  // provider that mints one-time credentials (Wallet) implements it and throws
  // when the credential was already consumed; AuthService calls it right
  // before issuing a session.
  consumeToken?(providerToken: string): Promise<void>;
}

export interface AuthProviderParams {
  provider: string;
}

export function AuthProvider(params: AuthProviderParams) {
  return function (target: any) {
    Injectable()(target);

    const existingMetadata =
      Reflect.getMetadata('auth-provider', AuthProviderAbstract) || [];

    existingMetadata.push({ target, provider: params.provider });

    Reflect.defineMetadata(
      'auth-provider',
      existingMetadata,
      AuthProviderAbstract
    );
  };
}
