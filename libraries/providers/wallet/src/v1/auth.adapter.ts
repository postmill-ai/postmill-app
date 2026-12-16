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

function walletChallengeKey(publicKey: string): string {
  return `wallet:${publicKey}`;
}

function hexToUint8Array(hex: string): Uint8Array {
  if (hex.startsWith('0x')) {
    hex = hex.slice(2);
  }
  if (!/^[0-9a-fA-F]*$/.test(hex)) {
    throw new Error('Invalid hex string. It must contain only hexadecimal characters.');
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

interface WalletPayload {
  publicKey: string;
  challenge: string;
  signature: string;
}

/**
 * Decode the callback `code`. It is attacker-controlled, so every failure —
 * non-base64, non-JSON, JSON null/primitives, or missing/blank identity
 * fields — is "cannot verify this caller" (`null`) rather than a
 * SyntaxError/TypeError escaping as a 500 (KAN-1629).
 */
function parseWalletPayload(code: string): WalletPayload | null {
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(code ?? '', 'base64').toString());
  } catch {
    return null;
  }

  // JSON.parse accepts `null` and primitives; reading fields off those would
  // throw a TypeError. Only a plain object can carry the callback fields.
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }

  const { publicKey, challenge, signature } = payload as Record<
    string,
    unknown
  >;
  if (
    typeof publicKey !== 'string' ||
    !publicKey.trim() ||
    typeof challenge !== 'string' ||
    !challenge.trim() ||
    typeof signature !== 'string' ||
    !signature.trim()
  ) {
    return null;
  }

  return { publicKey, challenge, signature };
}

class WalletAuthCapability implements AuthCapability {
  constructor(private readonly _redis: RedisLike) {}

  async generateLink(params?: { publicKey: string }): Promise<string> {
    if (!params?.publicKey) {
      return '';
    }
    const challenge = randomBytes(32).toString('hex');
    await this._redis.set(
      walletChallengeKey(params.publicKey),
      challenge,
      'EX',
      WALLET_CHALLENGE_TTL_SECONDS,
    );
    return challenge;
  }

  async getToken(code: string): Promise<string> {
    const payload = parseWalletPayload(code);
    if (!payload) {
      return '';
    }

    const { publicKey, challenge, signature } = payload;

    const redisGet = await this._redis.get(walletChallengeKey(publicKey));
    if (redisGet !== challenge) {
      return '';
    }

    // A malformed key/signature (bad base58, odd-length or non-hex hex, wrong
    // byte length) is an unverifiable caller, not a server failure: fail closed
    // so checkExists answers 400 instead of surfacing a 500 to Sentry.
    try {
      const publicKeyUint8 = bs58.decode(publicKey);
      const messageUint8 = new TextEncoder().encode(challenge);
      const signatureUint8 = hexToUint8Array(signature);
      const isValid = nacl.sign.detached.verify(
        messageUint8,
        signatureUint8,
        publicKeyUint8,
      );

      if (!isValid) {
        return '';
      }
    } catch {
      return '';
    }

    return code;
  }

  /**
   * One-time use: consume the stored challenge atomically (GETDEL). A second
   * exchange of the same signed payload finds no challenge and throws, so a
   * callback URL lifted from history/logs cannot mint another session before
   * the 60-second TTL expires.
   *
   * Called by AuthService only when this exchange actually authenticates (and
   * before the session JWT is minted), not on the intermediate
   * checkExists → register hop.
   */
  async consumeToken(providerToken: string): Promise<void> {
    const payload = parseWalletPayload(providerToken);
    if (!payload) {
      throw new Error('Invalid wallet login payload');
    }

    const { publicKey, challenge } = payload;
    const stored = await this._redis.getdel(walletChallengeKey(publicKey));
    if (stored !== challenge) {
      throw new Error('Wallet login challenge was already used or expired');
    }
  }

  async getUser(providerToken: string): Promise<AuthUserInfo | false> {
    // Fail closed. Returning a truthy { id: '', email: '' } made
    // loginOrRegisterProvider treat an unverifiable callback as a real user,
    // look up the shared empty provider id and mint a JWT/account for it
    // (KAN-1629 review). false is the AuthCapability "cannot verify" result.
    if ((await this.getToken(providerToken)) === '') {
      return false;
    }

    const payload = parseWalletPayload(providerToken);
    if (!payload) {
      return false;
    }

    const { publicKey } = payload;

    return {
      id: String(`wallet_${publicKey}`),
      email: String(`wallet_${publicKey}`),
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
