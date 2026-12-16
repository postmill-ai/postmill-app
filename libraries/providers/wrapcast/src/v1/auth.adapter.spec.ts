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
        makeCapability().getToken(encodedCode({ signer_uuid: 'signer-uuid' }))
      ).resolves.toBe('signer-uuid');
    });

    it('returns an empty token when the signer is not approved', async () => {
      lookupSigner.mockResolvedValue({ status: 'revoked', fid: 123 });

      await expect(
        makeCapability().getToken(encodedCode({ signer_uuid: 'signer-uuid' }))
      ).resolves.toBe('');
    });
  });
});
