import { describe, it, expect, vi, beforeEach } from 'vitest';
import bs58 from 'bs58';
import nacl from 'tweetnacl';

import { walletAuthModule } from './auth.adapter';

// In-memory stand-in for the ioRedis client the adapter receives through
// ctx.extras.redis. getdel is the atomic single-use primitive under test.
class FakeRedis {
  readonly values = new Map<string, string>();
  readonly setCalls: Array<[string, string, string, number]> = [];

  async set(key: string, value: string, mode: 'EX', ttl: number) {
    this.setCalls.push([key, value, mode, ttl]);
    this.values.set(key, value);
    return 'OK';
  }

  async get(key: string) {
    return this.values.get(key) ?? null;
  }

  async getdel(key: string) {
    const value = this.values.get(key) ?? null;
    this.values.delete(key);
    return value;
  }
}

function makeCtx(redis: FakeRedis) {
  return {
    credentials: {},
    encryption: {
      encrypt: (value: string) => `enc:${value}`,
      decrypt: (value: string) => value.replace(/^enc:/, ''),
    },
    fetch: vi.fn(),
    logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    telemetry: { recordCall: vi.fn() },
    extras: { redis },
  } as any;
}

const keyPair = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(7));
const publicKey = bs58.encode(keyPair.publicKey);
const validChallenge = 'wallet-challenge-123';

function signedPayload(challenge: string, signer = keyPair) {
  const signature = nacl.sign.detached(
    new TextEncoder().encode(challenge),
    signer.secretKey,
  );
  return Buffer.from(
    JSON.stringify({
      publicKey: bs58.encode(signer.publicKey),
      challenge,
      signature: Buffer.from(signature).toString('hex'),
    }),
  ).toString('base64');
}

beforeEach(() => {
  vi.clearAllMocks();
});

function encodedPayload(fields: Record<string, unknown>) {
  return Buffer.from(JSON.stringify(fields)).toString('base64');
}

const encoded = (payload: unknown) =>
  Buffer.from(JSON.stringify(payload)).toString('base64');

const validPayload = {
  publicKey,
  challenge: validChallenge,
  signature: Buffer.from(
    nacl.sign.detached(
      new TextEncoder().encode(validChallenge),
      keyPair.secretKey,
    ),
  ).toString('hex'),
};

function makeCapability(redis = new FakeRedis()) {
  redis.values.set(`wallet:${publicKey}:${validChallenge}`, validChallenge);
  return {
    redis,
    adapter: walletAuthModule.create(makeCtx(redis)),
  };
}

describe('walletAuthModule', () => {
  it('exposes the auth manifest shape', () => {
    expect(walletAuthModule.manifest).toMatchObject({
      domain: 'auth',
      providerId: 'wallet',
      version: 'v1',
      status: 'active',
      authType: 'none',
    });
  });

  it('generateLink stores a 60-second challenge per public key', async () => {
    const redis = new FakeRedis();
    const adapter = walletAuthModule.create(makeCtx(redis));

    const challenge = await adapter.generateLink({ publicKey });

    expect(challenge).toMatch(/^[0-9a-f]{64}$/);
    expect(redis.setCalls).toEqual([
      [`wallet:${publicKey}:${challenge}`, challenge, 'EX', 60],
    ]);
  });

  it('generateLink returns an empty string without a public key', async () => {
    const adapter = walletAuthModule.create(makeCtx(new FakeRedis()));
    expect(await adapter.generateLink()).toBe('');
  });

  it('verifies a challenge signed by the wallet and returns its identity', async () => {
    const redis = new FakeRedis();
    const adapter = walletAuthModule.create(makeCtx(redis));
    const challenge = await adapter.generateLink({ publicKey });
    const code = signedPayload(challenge);

    expect(await adapter.getToken(code)).toBe(code);
    expect(await adapter.getUser(code)).toEqual({
      id: `wallet_${publicKey}`,
      email: `wallet_${publicKey}`,
      emailVerified: false,
    });
  });

  it('rejects a signature that does not belong to the public key', async () => {
    const redis = new FakeRedis();
    const adapter = walletAuthModule.create(makeCtx(redis));
    const challenge = await adapter.generateLink({ publicKey });
    const attacker = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(9));

    expect(await adapter.getToken(signedPayload(challenge, attacker))).toBe('');
  });

  it('rejects a payload for a different (stale) challenge', async () => {
    const redis = new FakeRedis();
    const adapter = walletAuthModule.create(makeCtx(redis));
    await adapter.generateLink({ publicKey });

    expect(await adapter.getToken(signedPayload('deadbeef'))).toBe('');
  });

  describe('getUser fail-closed (KAN-1332)', () => {
    it('fails closed for a missing provider token without touching Redis', async () => {
      const redis = new FakeRedis();
      const adapter = walletAuthModule.create(makeCtx(redis));

      await expect(adapter.getUser('')).resolves.toBe(false);
      expect(redis.setCalls).toEqual([]);
      expect(redis.values.size).toBe(0);
    });

    it('fails closed for a payload without a signature', async () => {
      const redis = new FakeRedis();
      const adapter = walletAuthModule.create(makeCtx(redis));
      const challenge = await adapter.generateLink({ publicKey });

      await expect(
        adapter.getUser(encodedPayload({ publicKey, challenge, signature: '' }))
      ).resolves.toBe(false);
    });

    it('fails closed when the signature does not verify', async () => {
      const redis = new FakeRedis();
      const adapter = walletAuthModule.create(makeCtx(redis));
      const challenge = await adapter.generateLink({ publicKey });
      const attacker = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(9));
      const signature = nacl.sign.detached(
        new TextEncoder().encode(challenge),
        attacker.secretKey
      );

      await expect(
        adapter.getUser(
          encodedPayload({
            publicKey,
            challenge,
            signature: Buffer.from(signature).toString('hex'),
          })
        )
      ).resolves.toBe(false);
    });

    it('fails closed when the stored challenge does not match', async () => {
      const redis = new FakeRedis();
      const adapter = walletAuthModule.create(makeCtx(redis));
      await adapter.generateLink({ publicKey });

      await expect(adapter.getUser(signedPayload('deadbeef'))).resolves.toBe(
        false
      );
    });
  });

  describe('getToken malformed callbacks (KAN-1349)', () => {
    it('returns an empty token for a non-base64/non-JSON payload', async () => {
      const adapter = walletAuthModule.create(makeCtx(new FakeRedis()));
      await expect(adapter.getToken('abc')).resolves.toBe('');
    });

    it('returns an empty token for base64-encoded non-JSON', async () => {
      const adapter = walletAuthModule.create(makeCtx(new FakeRedis()));
      await expect(
        adapter.getToken(Buffer.from('not json').toString('base64'))
      ).resolves.toBe('');
    });

    it('returns an empty token for a JSON null payload', async () => {
      const adapter = walletAuthModule.create(makeCtx(new FakeRedis()));
      await expect(
        adapter.getToken(Buffer.from('null').toString('base64'))
      ).resolves.toBe('');
    });

    it('returns an empty token for an odd-length hex signature', async () => {
      const redis = new FakeRedis();
      const adapter = walletAuthModule.create(makeCtx(redis));
      const challenge = await adapter.generateLink({ publicKey });

      await expect(
        adapter.getToken(
          encodedPayload({ publicKey, challenge, signature: 'abc' })
        )
      ).resolves.toBe('');
    });

    it('returns an empty token for a non-base58 public key', async () => {
      const redis = new FakeRedis();
      const adapter = walletAuthModule.create(makeCtx(redis));
      const challenge = await adapter.generateLink({ publicKey });

      await expect(
        adapter.getToken(
          encodedPayload({ publicKey: '0OIl', challenge, signature: '00' })
        )
      ).resolves.toBe('');
    });

    it('getUser also fails closed for an undecodable payload', async () => {
      const adapter = walletAuthModule.create(makeCtx(new FakeRedis()));
      await expect(adapter.getUser('abc')).resolves.toBe(false);
    });
  });

  // A callback code is attacker-controlled: non-base64/non-JSON input, JSON
  // null/primitives and objects missing the callback fields must fail closed
  // as '' (a recoverable 400 in checkExists), never escape as a
  // SyntaxError/TypeError/500 to Sentry (KAN-1629).
  it.each([
    ['non-base64 garbage', '%%%'],
    ['empty code', ''],
    ['base64 that is not JSON', Buffer.from('not json').toString('base64')],
    ['JSON null', Buffer.from('null').toString('base64')],
    ['JSON array', encoded([publicKey, validChallenge, validPayload.signature])],
    ['JSON string', encoded('wallet')],
    ['JSON number', encoded(123)],
  ])('getToken fails closed for %s', async (_label, code) => {
    const { adapter, redis } = makeCapability();
    const getSpy = vi.spyOn(redis, 'get');

    await expect(adapter.getToken(code)).resolves.toBe('');
    expect(getSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['missing publicKey', { challenge: validChallenge, signature: validPayload.signature }],
    ['missing challenge', { publicKey, signature: validPayload.signature }],
    ['missing signature', { publicKey, challenge: validChallenge }],
    ['blank publicKey', { publicKey: '   ', challenge: validChallenge, signature: validPayload.signature }],
    ['non-string fields', { publicKey: 1, challenge: 2, signature: 3 }],
  ])('getToken fails closed for a payload with %s', async (_label, payload) => {
    const { adapter, redis } = makeCapability();
    const getSpy = vi.spyOn(redis, 'get');

    await expect(adapter.getToken(encoded(payload))).resolves.toBe('');
    expect(getSpy).not.toHaveBeenCalled();
  });

  it('getToken fails closed for an undecodable public key instead of throwing', async () => {
    const { adapter } = makeCapability();

    await expect(
      adapter.getToken(
        encoded({ ...validPayload, publicKey: 'not-a-base58-key!' }),
      ),
    ).resolves.toBe('');
  });

  it.each([
    ['odd-length hex', 'abc'],
    ['non-hex characters', 'zz'.repeat(32)],
    ['wrong signature length', 'ab'.repeat(10)],
  ])('getToken fails closed for a signature with %s', async (_label, badSignature) => {
    const { adapter } = makeCapability();

    await expect(
      adapter.getToken(encoded({ ...validPayload, signature: badSignature })),
    ).resolves.toBe('');
  });

  it('getToken rejects non-hex characters even when parseInt would parse the same byte', async () => {
    // parseInt('5z', 16) === parseInt('05', 16), so a lenient hex decoder
    // would accept a signature containing non-hex characters.
    const hex = validPayload.signature;
    const byteIndex = Array.from({ length: 64 }, (_, i) => i).find(
      (i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16) < 16,
    );
    expect(byteIndex).toBeDefined();
    const pairStart = byteIndex! * 2;
    const malformedSignature =
      hex.slice(0, pairStart) +
      hex[pairStart + 1] +
      'z' +
      hex.slice(pairStart + 2);
    const { adapter } = makeCapability();

    expect(malformedSignature).not.toBe(hex);
    await expect(
      adapter.getToken(
        encoded({ ...validPayload, signature: malformedSignature }),
      ),
    ).resolves.toBe('');
  });

  it('getToken propagates a Redis store failure instead of treating it as an invalid caller', async () => {
    const { adapter, redis } = makeCapability();
    const failure = new Error('redis unavailable');
    vi.spyOn(redis, 'get').mockRejectedValueOnce(failure);

    await expect(adapter.getToken(encoded(validPayload))).rejects.toBe(failure);
  });

  it('consumeToken makes the signed payload single-use', async () => {
    const redis = new FakeRedis();
    const adapter = walletAuthModule.create(makeCtx(redis));
    const code = signedPayload(await adapter.generateLink({ publicKey }));

    // The checkExists → register exchange verifies twice before consuming.
    expect(await adapter.getToken(code)).toBe(code);
    expect(await adapter.getToken(code)).toBe(code);

    await adapter.consumeToken(code);

    // A replay after consumption never verifies again.
    expect(await adapter.getToken(code)).toBe('');
    await expect(adapter.consumeToken(code)).rejects.toThrow(
      'already used or expired',
    );
  });

  it('consumeToken succeeds for exactly one of two concurrent replays', async () => {
    const redis = new FakeRedis();
    const adapter = walletAuthModule.create(makeCtx(redis));
    const code = signedPayload(await adapter.generateLink({ publicKey }));

    const results = await Promise.allSettled([
      adapter.consumeToken(code),
      adapter.consumeToken(code),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(await adapter.getToken(code)).toBe('');
  });

  // A replay of an older signed payload must not delete the challenge a newer
  // sign-in attempt just stored for the same wallet.
  it('consuming a stale challenge leaves a newer challenge usable', async () => {
    const redis = new FakeRedis();
    const adapter = walletAuthModule.create(makeCtx(redis));
    const stale = signedPayload(await adapter.generateLink({ publicKey }));
    const fresh = signedPayload(await adapter.generateLink({ publicKey }));

    await adapter.consumeToken(stale);

    expect(await adapter.getToken(fresh)).toBe(fresh);
    await adapter.consumeToken(fresh);
    expect(await adapter.getToken(fresh)).toBe('');
  });

  it('consumeToken fails closed when no challenge is stored', async () => {
    const adapter = walletAuthModule.create(makeCtx(new FakeRedis()));
    await expect(adapter.consumeToken(signedPayload('abc'))).rejects.toThrow(
      'already used or expired',
    );
  });

  it('consumeToken rejects a payload without a public key or challenge', async () => {
    const adapter = walletAuthModule.create(makeCtx(new FakeRedis()));
    const code = Buffer.from(JSON.stringify({ signature: '00' })).toString(
      'base64',
    );
    await expect(adapter.consumeToken(code)).rejects.toThrow(
      'Invalid wallet login payload',
    );
  });

  it('consumeToken rejects a malformed payload with a guard error, not a SyntaxError', async () => {
    const redis = new FakeRedis();
    const adapter = walletAuthModule.create(makeCtx(redis));
    const getdelSpy = vi.spyOn(redis, 'getdel');
    await expect(adapter.consumeToken('%%%')).rejects.toThrow(
      'Invalid wallet login payload',
    );
    expect(getdelSpy).not.toHaveBeenCalled();
  });

  // A truthy { id: '', email: '' } made loginOrRegisterProvider treat an
  // unverifiable callback as a real user and mint an account/JWT for the
  // shared empty provider id (KAN-1629 review). getUser must fail closed.
  it.each([
    ['non-base64 garbage', '%%%'],
    ['empty code', ''],
    ['base64 that is not JSON', Buffer.from('not json').toString('base64')],
    ['JSON null', Buffer.from('null').toString('base64')],
    ['missing signature', encoded({ publicKey, challenge: validChallenge })],
  ])('getUser fails closed for %s', async (_label, code) => {
    const { adapter, redis } = makeCapability();
    const getSpy = vi.spyOn(redis, 'get');

    await expect(adapter.getUser(code)).resolves.toBe(false);
    expect(getSpy).not.toHaveBeenCalled();
  });

  it('getUser fails closed when the challenge was never issued for the wallet', async () => {
    const { adapter, redis } = makeCapability();
    redis.values.delete(`wallet:${publicKey}:${validChallenge}`);

    await expect(adapter.getUser(encoded(validPayload))).resolves.toBe(false);
  });

  it('getUser fails closed when the signature belongs to another wallet', async () => {
    const { adapter } = makeCapability();
    const attacker = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(9));
    const forgedSignature = nacl.sign.detached(
      new TextEncoder().encode(validChallenge),
      attacker.secretKey,
    );
    const code = encoded({
      publicKey,
      challenge: validChallenge,
      signature: Buffer.from(forgedSignature).toString('hex'),
    });

    await expect(adapter.getUser(code)).resolves.toBe(false);
  });

  describe('getUser', () => {
    it('fails closed for a missing provider token (KAN-1332)', async () => {
      const redis = new FakeRedis();
      const adapter = walletAuthModule.create(makeCtx(redis));

      await expect(adapter.getUser('')).resolves.toBe(false);
    });

    it('fails closed for a payload without a signature (KAN-1332)', async () => {
      const redis = new FakeRedis();
      const adapter = walletAuthModule.create(makeCtx(redis));
      await adapter.generateLink({ publicKey });

      await expect(
        adapter.getUser(
          Buffer.from(
            JSON.stringify({ publicKey, challenge: 'abc', signature: '' }),
          ).toString('base64'),
        )
      ).resolves.toBe(false);
    });

    it('fails closed when the signature does not verify (KAN-1332)', async () => {
      const redis = new FakeRedis();
      const adapter = walletAuthModule.create(makeCtx(redis));
      const challenge = await adapter.generateLink({ publicKey });
      const attacker = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(9));

      await expect(
        adapter.getUser(signedPayload(challenge, attacker))
      ).resolves.toBe(false);
    });

    it('fails closed when the stored challenge does not match', async () => {
      const redis = new FakeRedis();
      const adapter = walletAuthModule.create(makeCtx(redis));
      await adapter.generateLink({ publicKey });
      const code = signedPayload('b'.repeat(64));

      await expect(adapter.getUser(code)).resolves.toBe(false);
    });

    it('returns the wallet identity for a valid signature', async () => {
      const redis = new FakeRedis();
      const adapter = walletAuthModule.create(makeCtx(redis));
      const code = signedPayload(await adapter.generateLink({ publicKey }));

      await expect(adapter.getUser(code)).resolves.toEqual({
        id: `wallet_${publicKey}`,
        email: `wallet_${publicKey}`,
        emailVerified: false,
      });
    });
  });
});
