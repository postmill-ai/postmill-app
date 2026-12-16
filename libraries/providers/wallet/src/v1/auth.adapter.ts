import {
  ProviderModule,
  ProviderRuntimeContext,
  AuthCapability,
  AuthUserInfo,
} from '@postmill-ai/provider-kernel';
import { randomBytes } from 'crypto';
import bs58 from 'bs58';
import nacl from 'tweetnacl';

import { metadata as providerMetadata } from './metadata';
// Minimal structural type for the ioRedis client the wallet nonce store needs.
// The real client is threaded in via ctx.extras.redis by the auth provider
// manager, so this package never imports nestjs-libraries.
interface RedisLike {
  set(key: string, value: string, mode: 'EX', ttl: number): Promise<unknown>;
  get(key: string): Promise<string | null>;
  // Redis GETDEL (>= 6.2): returns the value and removes the key atomically.
  // Consuming a challenge with this is what makes wallet login single-use.
  getdel(key: string): Promise<string | null>;
}

// Self-contained kernel auth module for Solana wallet login. Mirrors the legacy
// apps/backend wallet.provider.ts (challenge/response signature verification);
// the legacy class is kept for the PROVIDER_KERNEL=legacy decorator path. Wallet
// has no AuthProviderConfig row, so there is no DB/env credential resolution.

const WALLET_CHALLENGE_TTL_SECONDS = 60;

// The challenge is part of the key so consuming one signed payload can never
// delete a newer challenge issued for the same wallet. A single
// `wallet:<publicKey>` key would make a stale replay GETDEL the replacement
// challenge before noticing the value does not match.
function walletChallengeKey(publicKey: string, challenge: string): string {
  return `wallet:${publicKey}:${challenge}`;
}

interface WalletPayload {
  publicKey: string;
  challenge: string;
  signature: string;
}

function parsePayload(code: string): WalletPayload {
  return JSON.parse(Buffer.from(code, 'base64').toString());
}

function hexToUint8Array(hex: string): Uint8Array {
  if (hex.startsWith('0x')) {
    hex = hex.slice(2);
  }
  if (hex.length % 2 !== 0) {
    throw new Error('Invalid hex string. It must have an even length.');
  }
  const byteLength = hex.length / 2;
  const uint8Array = new Uint8Array(byteLength);
  for (let i = 0; i < byteLength; i++) {
    uint8Array[i] = parseInt(hex.substr(i * 2, 2), 16);
  }
  return uint8Array;
}

class WalletAuthCapability implements AuthCapability {
  constructor(private readonly _redis: RedisLike) {}

  async generateLink(params?: { publicKey: string }): Promise<string> {
    if (!params?.publicKey) {
      return '';
    }
    const challenge = randomBytes(32).toString('hex');
    await this._redis.set(
      walletChallengeKey(params.publicKey, challenge),
      challenge,
      'EX',
      WALLET_CHALLENGE_TTL_SECONDS,
    );
    return challenge;
  }

  async getToken(code: string): Promise<string> {
    // A callback payload is attacker-controlled: non-base64, non-JSON,
    // non-object and malformed hex must fail closed as '' (a recoverable 400
    // in checkExists), never escape as a SyntaxError/TypeError/500 to Sentry
    // (KAN-1349).
    let payload: unknown;
    try {
      payload = parsePayload(code);
    } catch {
      return '';
    }

    // JSON.parse accepts `null` and primitives; destructuring those would throw
    // a TypeError (another 500). Only an object can carry the fields below.
    if (!payload || typeof payload !== 'object') {
      return '';
    }

    const { publicKey, challenge, signature } = payload as Partial<WalletPayload>;
    if (!publicKey || !challenge || !signature) {
      return '';
    }

    const redisGet = await this._redis.get(
      walletChallengeKey(publicKey, challenge),
    );
    if (redisGet !== challenge) {
      return '';
    }

    let isValid = false;
    try {
      isValid = nacl.sign.detached.verify(
        new TextEncoder().encode(challenge),
        hexToUint8Array(signature),
        bs58.decode(publicKey),
      );
    } catch {
      // Odd-length/invalid hex, non-base58 public key, wrong-length inputs.
      return '';
    }

    return isValid ? code : '';
  }

  /**
   * One-time use: consume the stored challenge atomically (GETDEL). A second
   * exchange of the same signed payload finds no challenge and throws, so a
   * callback URL lifted from history/logs cannot mint another session before
   * the 60-second TTL expires.
   *
   * Called by AuthService.checkExists after the signature is verified, before
   * it mints a session JWT (existing account) or a login ticket (new
   * account). The register/login hop only redeems that ticket and never calls
   * this.
   */
  async consumeToken(providerToken: string): Promise<void> {
    const { publicKey, challenge } = parsePayload(providerToken);
    if (!publicKey || !challenge) {
      throw new Error('Invalid wallet login payload');
    }

    const stored = await this._redis.getdel(
      walletChallengeKey(publicKey, challenge),
    );
    if (stored !== challenge) {
      throw new Error('Wallet login challenge was already used or expired');
    }
  }

  async getUser(providerToken: string): Promise<AuthUserInfo | false> {
    // Fail closed: a missing/replayed/bad signature has no identity. Returning
    // a truthy { id: '', email: '' } here resolved to one shared account that
    // anyone could log into (KAN-1332).
    if (!providerToken) {
      return false;
    }
    if ((await this.getToken(providerToken)) === '') {
      return false;
    }

    const { publicKey } = parsePayload(providerToken);

    return {
      id: String(`wallet_${publicKey}`),
      email: String(`wallet_${publicKey}`),
      // Wallet identities have no inbox at all — never verified.
      emailVerified: false,
    };
  }

  async postRegistration(): Promise<void> {}
}

export const walletAuthModule: ProviderModule<any, any> = {
  metadata: providerMetadata,
  manifest: {
    domain: 'auth',
    providerId: 'wallet',
    version: 'v1',
    displayName: 'Wallet',
    status: 'active',
    credentialFields: [],
    capabilities: {},
    authType: 'none',
  },
  create: (ctx: ProviderRuntimeContext) =>
    new WalletAuthCapability(ctx.extras?.redis as RedisLike),
};
