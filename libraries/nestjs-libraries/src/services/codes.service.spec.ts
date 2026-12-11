import { beforeEach, describe, expect, it } from 'vitest';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import {
  CodesService,
  MAX_LIFETIME_CODES_PER_REQUEST,
} from './codes.service';

describe('CodesService', () => {
  beforeEach(() => {
    process.env.JWT_SECRET = 'test-jwt-secret-key-for-testing-only';
  });

  describe('mintLifetimeCodes', () => {
    it('mints encrypted, uniquely redeemable codes', () => {
      const codes = new CodesService().mintLifetimeCodes(3);

      expect(codes).toHaveLength(3);
      expect(new Set(codes).size).toBe(3);

      const plaintexts = codes.map((code) => AuthService.fixedDecryption(code));
      expect(new Set(plaintexts).size).toBe(3);
      for (const plaintext of plaintexts) {
        // `lifetimeDeal` records this decrypted value in UsedCodes.
        expect(plaintext).toMatch(/^[a-f0-9]{64}:\d+$/);
      }
    });

    it('defaults to one code', () => {
      expect(new CodesService().mintLifetimeCodes()).toHaveLength(1);
    });

    it('rejects counts outside the supported batch range', () => {
      const service = new CodesService();
      expect(() => service.mintLifetimeCodes(0)).toThrowError(
        /between 1 and/
      );
      expect(() =>
        service.mintLifetimeCodes(MAX_LIFETIME_CODES_PER_REQUEST + 1)
      ).toThrowError(/between 1 and/);
      expect(() => service.mintLifetimeCodes(1.5)).toThrowError(
        /between 1 and/
      );
    });
  });

  describe('generateCodes', () => {
    it('generates a batch from an encrypted seed', () => {
      const encryptedSeed = AuthService.fixedEncryption('operator-seed');
      const codes = new CodesService()
        .generateCodes(encryptedSeed, 2)
        .split('\n');

      expect(codes).toHaveLength(2);
      expect(codes.map((code) => AuthService.fixedDecryption(code))).toEqual([
        'operator-seed:0',
        'operator-seed:1',
      ]);
    });

    it('returns an empty string for a seed that is not decryptable', () => {
      expect(new CodesService().generateCodes('not-encrypted', 2)).toBe('');
    });
  });
});
