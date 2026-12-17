import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NotFoundException } from '@nestjs/common';
import * as crypto from 'crypto';
import { ApiKeysService } from './api-keys.service';
import { ApiKeysRepository } from './api-keys.repository';

const sha256 = (value: string) =>
  crypto.createHash('sha256').update(value).digest('hex');

describe('ApiKeysService', () => {
  let repo: {
    create: ReturnType<typeof vi.fn>;
    listForUserOrg: ReturnType<typeof vi.fn>;
    findActiveByHash: ReturnType<typeof vi.fn>;
    findOwnedExpiry: ReturnType<typeof vi.fn>;
    findOwned: ReturnType<typeof vi.fn>;
    revoke: ReturnType<typeof vi.fn>;
    rotate: ReturnType<typeof vi.fn>;
    touchLastUsed: ReturnType<typeof vi.fn>;
  };
  let service: ApiKeysService;

  beforeEach(() => {
    repo = {
      create: vi.fn().mockResolvedValue({ id: 'key-1' }),
      listForUserOrg: vi.fn().mockResolvedValue([]),
      findActiveByHash: vi.fn().mockResolvedValue(null),
      findOwnedExpiry: vi.fn().mockResolvedValue({ expiresAt: null }),
      findOwned: vi.fn().mockResolvedValue({ id: 'key-1' }),
      revoke: vi.fn().mockResolvedValue({ count: 1 }),
      rotate: vi.fn().mockResolvedValue({ id: 'key-2' }),
      touchLastUsed: vi.fn().mockResolvedValue({ count: 1 }),
    };
    service = new ApiKeysService(repo as unknown as ApiKeysRepository);
  });

  describe('createKey', () => {
    it('returns a pm_live_ plaintext once and stores only the sha256 hash + prefix', async () => {
      const result = await service.createKey('user-1', 'org-1', 'My key');

      expect(result.plaintext).toMatch(/^pm_live_/);
      expect(result.name).toBe('My key');

      expect(repo.create).toHaveBeenCalledTimes(1);
      const stored = repo.create.mock.calls[0][0];
      expect(stored.organizationId).toBe('org-1');
      expect(stored.userId).toBe('user-1');
      expect(stored.name).toBe('My key');
      // only the sha256 of the plaintext is persisted — never the plaintext
      expect(stored.hashedKey).toBe(sha256(result.plaintext));
      expect(stored.hashedKey).not.toBe(result.plaintext);
      expect(Object.values(stored)).not.toContain(result.plaintext);
      expect(stored).not.toHaveProperty('plaintext');
    });

    it('stores a display prefix derived from the plaintext', async () => {
      const result = await service.createKey('user-1', 'org-1', 'My key');
      const stored = repo.create.mock.calls[0][0];

      expect(stored.prefix).toBe(`pm_live_${result.plaintext.slice(8, 12)}`);
      expect(result.prefix).toBe(stored.prefix);
      // the prefix alone is not enough to reconstruct the key
      expect(stored.prefix.length).toBeLessThan(result.plaintext.length);
    });

    it('generates a unique key each call', async () => {
      const first = await service.createKey('user-1', 'org-1', 'a');
      const second = await service.createKey('user-1', 'org-1', 'b');
      expect(first.plaintext).not.toBe(second.plaintext);
    });

    it('passes expiresAt through as a Date, or null when omitted', async () => {
      await service.createKey('user-1', 'org-1', 'expiring', '2030-01-01T00:00:00.000Z');
      expect(repo.create.mock.calls[0][0].expiresAt).toEqual(
        new Date('2030-01-01T00:00:00.000Z'),
      );

      await service.createKey('user-1', 'org-1', 'forever');
      expect(repo.create.mock.calls[1][0].expiresAt).toBeNull();
    });

    it('rejects a past expiresAt before writing any key', async () => {
      await expect(
        service.createKey(
          'user-1',
          'org-1',
          'already expired',
          '2020-01-01T00:00:00.000Z',
        ),
      ).rejects.toThrow('Choose a future expiry for the API key');

      expect(repo.create).not.toHaveBeenCalled();
    });
  });

  describe('rotateKey', () => {
    it('revokes the old key and creates the replacement in one atomic repository call', async () => {
      const result = await service.rotateKey('old-key-id', 'user-1', 'org-1', 'rotated');

      expect(repo.findOwnedExpiry).toHaveBeenCalledWith(
        'old-key-id',
        'user-1',
        'org-1',
      );
      expect(repo.rotate).toHaveBeenCalledTimes(1);
      expect(repo.rotate).toHaveBeenCalledWith('old-key-id', 'user-1', 'org-1', {
        name: 'rotated',
        hashedKey: sha256(result.plaintext),
        prefix: `pm_live_${result.plaintext.slice(8, 12)}`,
        expiresAt: null,
      });
      // Rotation is a single repository operation; the service must not issue
      // a standalone revoke that could commit before a failed insert.
      expect(repo.revoke).not.toHaveBeenCalled();
      expect(repo.create).not.toHaveBeenCalled();
      expect(result.plaintext).toMatch(/^pm_live_/);
      expect(result.name).toBe('rotated');
    });

    it('passes an explicit future expiresAt through as a Date', async () => {
      await service.rotateKey(
        'old-key-id',
        'user-1',
        'org-1',
        'rotated',
        '2030-01-01T00:00:00.000Z',
      );

      expect(repo.rotate.mock.calls[0][3].expiresAt).toEqual(
        new Date('2030-01-01T00:00:00.000Z'),
      );
    });

    it('returns no replacement when the atomic rotation fails', async () => {
      repo.rotate.mockRejectedValue(new Error('insert failed'));

      await expect(
        service.rotateKey('old-key-id', 'user-1', 'org-1', 'rotated'),
      ).rejects.toThrow('insert failed');

      expect(repo.revoke).not.toHaveBeenCalled();
      expect(repo.create).not.toHaveBeenCalled();
    });

    it('returns 404 and no replacement when the key is already revoked', async () => {
      // The conditional revoke found no active row, so the repository returns
      // null instead of creating a replacement.
      repo.findOwnedExpiry.mockResolvedValue(null);
      repo.rotate.mockResolvedValue(null);

      await expect(
        service.rotateKey('revoked-key-id', 'user-1', 'org-1', 'rotated'),
      ).rejects.toBeInstanceOf(NotFoundException);

      expect(repo.rotate).toHaveBeenCalledTimes(1);
      expect(repo.revoke).not.toHaveBeenCalled();
      expect(repo.create).not.toHaveBeenCalled();
    });

    it('still answers 404 for a revoked key when the request carries a past expiry', async () => {
      repo.findOwnedExpiry.mockResolvedValue(null);
      repo.rotate.mockResolvedValue(null);

      await expect(
        service.rotateKey(
          'revoked-key-id',
          'user-1',
          'org-1',
          'rotated',
          '2020-01-01T00:00:00.000Z',
        ),
      ).rejects.toBeInstanceOf(NotFoundException);

      expect(repo.rotate).toHaveBeenCalledTimes(1);
      expect(repo.create).not.toHaveBeenCalled();
    });

    it('preserves the old key\'s expiry when no new expiry is supplied', async () => {
      const oldExpiry = new Date('2030-01-01T00:00:00.000Z');
      repo.findOwnedExpiry.mockResolvedValue({ expiresAt: oldExpiry });

      await service.rotateKey('old-key-id', 'user-1', 'org-1', 'rotated');

      expect(repo.rotate.mock.calls[0][3].expiresAt).toEqual(oldExpiry);
    });

    it('keeps an already non-expiring key non-expiring when no expiry is supplied', async () => {
      repo.findOwnedExpiry.mockResolvedValue({ expiresAt: null });

      await service.rotateKey('old-key-id', 'user-1', 'org-1', 'rotated');

      expect(repo.rotate.mock.calls[0][3].expiresAt).toBeNull();
    });

    it('uses an explicitly supplied expiry instead of the old key\'s expiry', async () => {
      repo.findOwnedExpiry.mockResolvedValue({
        expiresAt: new Date('2030-01-01T00:00:00.000Z'),
      });

      await service.rotateKey(
        'old-key-id',
        'user-1',
        'org-1',
        'rotated',
        '2031-06-15T00:00:00.000Z',
      );

      expect(repo.rotate.mock.calls[0][3].expiresAt).toEqual(
        new Date('2031-06-15T00:00:00.000Z'),
      );
    });

    it('rejects an expired key that has no replacement expiry, before any write', async () => {
      repo.findOwnedExpiry.mockResolvedValue({
        expiresAt: new Date('2020-01-01T00:00:00.000Z'),
      });

      await expect(
        service.rotateKey('old-key-id', 'user-1', 'org-1', 'rotated'),
      ).rejects.toThrow('Choose a future expiry for the replacement key');

      expect(repo.revoke).not.toHaveBeenCalled();
      expect(repo.create).not.toHaveBeenCalled();
      expect(repo.rotate).not.toHaveBeenCalled();
    });

    it('rejects an explicit past expiresAt before any write', async () => {
      repo.findOwnedExpiry.mockResolvedValue({ expiresAt: null });

      await expect(
        service.rotateKey(
          'old-key-id',
          'user-1',
          'org-1',
          'rotated',
          '2020-01-01T00:00:00.000Z',
        ),
      ).rejects.toThrow('Choose a future expiry for the replacement key');

      expect(repo.revoke).not.toHaveBeenCalled();
      expect(repo.create).not.toHaveBeenCalled();
      expect(repo.rotate).not.toHaveBeenCalled();
    });

    it('rotates an expired key when the replacement has a future expiry', async () => {
      repo.findOwnedExpiry.mockResolvedValue({
        expiresAt: new Date('2020-01-01T00:00:00.000Z'),
      });
      const replacementExpiry = new Date('2031-06-15T00:00:00.000Z');

      await service.rotateKey(
        'old-key-id',
        'user-1',
        'org-1',
        'rotated',
        replacementExpiry.toISOString(),
      );

      expect(repo.rotate).toHaveBeenCalledTimes(1);
      expect(repo.rotate.mock.calls[0][3].expiresAt).toEqual(replacementExpiry);
    });
  });

  describe('revokeKey', () => {
    it('revokes scoped to the requesting user and org', async () => {
      const result = await service.revokeKey('key-1', 'user-1', 'org-1');
      expect(repo.revoke).toHaveBeenCalledWith('key-1', 'user-1', 'org-1');
      expect(result).toEqual({ count: 1 });
      expect(repo.findOwned).not.toHaveBeenCalled();
    });

    it('succeeds idempotently when an owned key is already revoked', async () => {
      // A retry (or a concurrent revoke that already won) matches no active
      // row in the conditional updateMany, but the owned key still exists in
      // the desired revoked state, so the request must answer success.
      repo.revoke.mockResolvedValue({ count: 0 });
      repo.findOwned.mockResolvedValue({ id: 'key-1' });

      const result = await service.revokeKey('key-1', 'user-1', 'org-1');

      expect(result).toEqual({ count: 0 });
      expect(repo.revoke).toHaveBeenCalledWith('key-1', 'user-1', 'org-1');
      expect(repo.findOwned).toHaveBeenCalledWith('key-1', 'user-1', 'org-1');
    });

    it('answers 404 when no owned key exists', async () => {
      // A missing or foreign key matches no row in the conditional
      // updateMany and has no owned row, so the controller must answer 404.
      repo.revoke.mockResolvedValue({ count: 0 });
      repo.findOwned.mockResolvedValue(null);

      await expect(
        service.revokeKey('unknown-key-id', 'user-1', 'org-1'),
      ).rejects.toBeInstanceOf(NotFoundException);

      expect(repo.revoke).toHaveBeenCalledTimes(1);
      expect(repo.findOwned).toHaveBeenCalledWith('unknown-key-id', 'user-1', 'org-1');
    });
  });

  describe('listKeys', () => {
    it('lists only the requesting user\'s keys in the current org', async () => {
      await service.listKeys('user-1', 'org-1');
      expect(repo.listForUserOrg).toHaveBeenCalledWith('user-1', 'org-1');
    });
  });

  describe('findActiveByHash', () => {
    it('returns the active key for a hash', async () => {
      const active = { id: 'key-1', revokedAt: null, expiresAt: null };
      repo.findActiveByHash.mockResolvedValue(active);

      const result = await service.findActiveByHash('some-hash');
      expect(repo.findActiveByHash).toHaveBeenCalledWith('some-hash');
      expect(result).toBe(active);
    });

    it('returns null for revoked/expired keys (repository filters them out)', async () => {
      // revoked/expired filtering lives in the repository's findActiveByHash
      // where clause; the service contract is simply: filtered key → null.
      repo.findActiveByHash.mockResolvedValue(null);
      await expect(service.findActiveByHash('revoked-or-expired')).resolves.toBeNull();
    });
  });

  describe('touchLastUsed', () => {
    it('delegates to the repository scoped by org', async () => {
      await service.touchLastUsed('key-1', 'org-1');
      expect(repo.touchLastUsed).toHaveBeenCalledWith('key-1', 'org-1');
    });
  });
});
