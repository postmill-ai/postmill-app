import { describe, it, expect, vi, beforeEach } from 'vitest';
import bs58 from 'bs58';
import nacl from 'tweetnacl';

import { walletAuthModule } from './auth.adapter';

function makeRedis(overrides: Partial<{ get: any }> = {}) {
  return {
    set: vi.fn().mockResolvedValue('OK'),
    get: vi.fn().mockResolvedValue(null),
    ...overrides,
  };
}

function makeCapability(redis = makeRedis()) {
  return walletAuthModule.create({
    extras: { redis },
  } as any) as unknown as {
    getToken(code: string): Promise<string>;
    getUser(providerToken: string): Promise<any>;
  };
}

const { publicKey, secretKey } = nacl.sign.keyPair();
const publicKeyEncoded = bs58.encode(publicKey);
const challenge = 'a'.repeat(64);

function payload(overrides: Record<string, unknown> = {}) {
  return Buffer.from(
    JSON.stringify({
      publicKey: publicKeyEncoded,
      challenge,
      signature: Buffer.from(
        nacl.sign.detached(new TextEncoder().encode(challenge), secretKey)
      ).toString('hex'),
      ...overrides,
    })
  ).toString('base64');
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('walletAuthModule', () => {
  describe('getUser', () => {
    it('fails closed for a missing provider token (KAN-1332)', async () => {
      const redis = makeRedis();

      await expect(makeCapability(redis).getUser('')).resolves.toBe(false);
      expect(redis.get).not.toHaveBeenCalled();
    });

    it('fails closed for a payload without a signature (KAN-1332)', async () => {
      const redis = makeRedis({ get: vi.fn().mockResolvedValue(challenge) });

      await expect(
        makeCapability(redis).getUser(payload({ signature: '' }))
      ).resolves.toBe(false);
    });

    it('fails closed when the signature does not verify (KAN-1332)', async () => {
      const redis = makeRedis({ get: vi.fn().mockResolvedValue(challenge) });

      await expect(
        makeCapability(redis).getUser(
          payload({
            signature: Buffer.from(
              nacl.sign.detached(new TextEncoder().encode('other'), secretKey)
            ).toString('hex'),
          })
        )
      ).resolves.toBe(false);
    });

    it('fails closed when the stored challenge does not match', async () => {
      const redis = makeRedis({ get: vi.fn().mockResolvedValue('b'.repeat(64)) });

      await expect(makeCapability(redis).getUser(payload())).resolves.toBe(
        false
      );
    });

    it('returns the wallet identity for a valid signature', async () => {
      const redis = makeRedis({ get: vi.fn().mockResolvedValue(challenge) });

      await expect(makeCapability(redis).getUser(payload())).resolves.toEqual({
        id: `wallet_${publicKeyEncoded}`,
        email: `wallet_${publicKeyEncoded}`,
      });
    });
  });
});
