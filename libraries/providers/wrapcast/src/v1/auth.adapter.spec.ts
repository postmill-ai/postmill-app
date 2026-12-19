import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { lookupSigner } = vi.hoisted(() => ({ lookupSigner: vi.fn() }));

vi.mock('@neynar/nodejs-sdk', () => ({
  NeynarAPIClient: class {
    lookupSigner = lookupSigner;
  },
}));

import { wrapcastAuthModule } from './auth.adapter';

const ORIGINAL_ENV = { ...process.env };

function makeCapability() {
  return wrapcastAuthModule.create({
    extras: {},
  } as any) as unknown as {
    getToken(code: string): Promise<string>;
    getUser(providerToken: string): Promise<any>;
  };
}

function encodedCode(payload: Record<string, unknown>) {
  return Buffer.from(JSON.stringify(payload)).toString('base64');
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.NEYNAR_SECRET_KEY = 'neynar-key';
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe('wrapcastAuthModule (Farcaster)', () => {
  describe('getUser', () => {
    it('fails closed for a missing provider token without calling Neynar (KAN-1332)', async () => {
      await expect(makeCapability().getUser('')).resolves.toBe(false);
      expect(lookupSigner).not.toHaveBeenCalled();
    });

    it('fails closed when the signer is not approved (KAN-1332)', async () => {
      lookupSigner.mockResolvedValue({ status: 'pending_approval', fid: 1 });

      await expect(makeCapability().getUser('signer-uuid')).resolves.toBe(
        false
      );
    });

    it('fails closed for an approved signer response with no fid (KAN-1522)', async () => {
      lookupSigner.mockResolvedValue({ status: 'approved' });

      await expect(makeCapability().getUser('signer-uuid')).resolves.toBe(
        false
      );
    });

    it.each([
      '00000000-0000-4000-8000-000000000000',
      'not-a-uuid',
    ])(
      'fails closed when Neynar rejects the signer uuid %j with a 4xx (KAN-1602)',
      async (signerUuid) => {
        lookupSigner.mockRejectedValue(
          Object.assign(new Error('Signer not found'), {
            response: { status: 404 },
          })
        );

        await expect(makeCapability().getUser(signerUuid)).resolves.toBe(false);
      }
    );

    it('rethrows a Neynar 5xx instead of treating it as an invalid signer (KAN-1602)', async () => {
      const failure = Object.assign(new Error('Neynar unavailable'), {
        response: { status: 503 },
      });
      lookupSigner.mockRejectedValue(failure);

      await expect(makeCapability().getUser('signer-uuid')).rejects.toBe(
        failure
      );
    });

    it.each([401, 402, 403, 429])(
      'rethrows a Neynar %i (API key, plan or rate limit) instead of treating it as an invalid signer (KAN-1602)',
      async (status) => {
        const failure = Object.assign(new Error('Neynar account error'), {
          response: { status },
        });
        lookupSigner.mockRejectedValue(failure);

        await expect(makeCapability().getUser('signer-uuid')).rejects.toBe(
          failure
        );
      }
    );

    it('returns the Farcaster identity for an approved signer', async () => {
      lookupSigner.mockResolvedValue({
        status: 'approved',
        fid: 123,
        display_name: 'Ada',
      });

      await expect(makeCapability().getUser('signer-uuid')).resolves.toEqual({
        id: 'farcaster_123',
        email: 'farcaster_123',
        emailVerified: false,
        name: 'Ada',
      });
    });
  });

  describe('getToken', () => {
    it('returns the signer uuid for an approved signer', async () => {
      lookupSigner.mockResolvedValue({ status: 'approved', fid: 123 });

      await expect(
        makeCapability().getToken(
          encodedCode({ fid: 123, signer_uuid: 'signer-uuid' })
        )
      ).resolves.toBe('signer-uuid');
    });

    it('returns an empty token when the signer is not approved', async () => {
      lookupSigner.mockResolvedValue({ status: 'revoked', fid: 123 });

      await expect(
        makeCapability().getToken(
          encodedCode({ fid: 123, signer_uuid: 'signer-uuid' })
        )
      ).resolves.toBe('');
    });

    it.each([
      '00000000-0000-4000-8000-000000000000',
      'not-a-uuid',
    ])(
      'fails closed when Neynar rejects the signer uuid %j with a 4xx (KAN-1602)',
      async (signerUuid) => {
        lookupSigner.mockRejectedValue(
          Object.assign(new Error('Signer not found'), {
            response: { status: 404 },
          })
        );

        await expect(
          makeCapability().getToken(
            encodedCode({ fid: 123, signer_uuid: signerUuid })
          )
        ).resolves.toBe('');
      }
    );

    it('rethrows a Neynar 5xx instead of treating it as an invalid signer (KAN-1602)', async () => {
      const failure = Object.assign(new Error('Neynar unavailable'), {
        response: { status: 503 },
      });
      lookupSigner.mockRejectedValue(failure);

      await expect(
        makeCapability().getToken(
          encodedCode({ fid: 123, signer_uuid: 'signer-uuid' })
        )
      ).rejects.toBe(failure);
    });

    it.each([401, 402, 403, 429])(
      'rethrows a Neynar %i (API key, plan or rate limit) instead of treating it as an invalid signer (KAN-1602)',
      async (status) => {
        const failure = Object.assign(new Error('Neynar account error'), {
          response: { status },
        });
        lookupSigner.mockRejectedValue(failure);

        await expect(
          makeCapability().getToken(
            encodedCode({ fid: 123, signer_uuid: 'signer-uuid' })
          )
        ).rejects.toBe(failure);
      }
    );

    it('fails closed for a base64 payload that decodes to JSON null (KAN-1522)', async () => {
      await expect(
        makeCapability().getToken(Buffer.from('null').toString('base64'))
      ).resolves.toBe('');
      expect(lookupSigner).not.toHaveBeenCalled();
    });

    it('fails closed for invalid base64 or JSON (KAN-1522)', async () => {
      await expect(makeCapability().getToken('%%%')).resolves.toBe('');
      await expect(
        makeCapability().getToken(Buffer.from('not json').toString('base64'))
      ).resolves.toBe('');
      expect(lookupSigner).not.toHaveBeenCalled();
    });

    it('fails closed for JSON primitives instead of an object (KAN-1522)', async () => {
      for (const payload of [123, 'string', [], true]) {
        await expect(
          makeCapability().getToken(encodedCode(payload as never))
        ).resolves.toBe('');
      }
      expect(lookupSigner).not.toHaveBeenCalled();
    });

    it('fails closed for a payload object with no fid (KAN-1522)', async () => {
      await expect(
        makeCapability().getToken(encodedCode({ signer_uuid: 'signer-uuid' }))
      ).resolves.toBe('');
      expect(lookupSigner).not.toHaveBeenCalled();
    });

    it('fails closed for a payload object with no signer_uuid (KAN-1522)', async () => {
      await expect(
        makeCapability().getToken(encodedCode({ fid: 123 }))
      ).resolves.toBe('');
      await expect(
        makeCapability().getToken(
          encodedCode({ fid: 123, signer_uuid: '   ' })
        )
      ).resolves.toBe('');
      expect(lookupSigner).not.toHaveBeenCalled();
    });
  });
});
