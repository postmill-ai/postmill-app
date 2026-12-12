import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ApiKeysRepository } from './api-keys.repository';
import { PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';

describe('ApiKeysRepository', () => {
  let repository: ApiKeysRepository;
  let tx: {
    apiKey: {
      updateMany: ReturnType<typeof vi.fn>;
      create: ReturnType<typeof vi.fn>;
    };
  };
  let prisma: {
    $transaction: ReturnType<typeof vi.fn>;
    apiKey: {
      findFirst: ReturnType<typeof vi.fn>;
      updateMany: ReturnType<typeof vi.fn>;
    };
  };

  beforeEach(() => {
    tx = {
      apiKey: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        create: vi.fn().mockResolvedValue({ id: 'new-key-id' }),
      },
    };
    prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
      apiKey: {
        findFirst: vi.fn().mockResolvedValue({ expiresAt: null }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    repository = new ApiKeysRepository(prisma as unknown as PrismaService);
  });

  describe('revoke', () => {
    it('only revokes an active key in one conditional updateMany', async () => {
      const result = await repository.revoke('old-key-id', 'user-1', 'org-1');

      expect(prisma.apiKey.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'old-key-id',
          userId: 'user-1',
          organizationId: 'org-1',
          revokedAt: null,
        },
        data: { revokedAt: expect.any(Date) },
      });
      expect(result).toEqual({ count: 1 });
    });
  });

  describe('findOwnedExpiry', () => {
    it('scopes the read to the owner, org, and an active key', async () => {
      await repository.findOwnedExpiry('old-key-id', 'user-1', 'org-1');

      expect(prisma.apiKey.findFirst).toHaveBeenCalledWith({
        where: {
          id: 'old-key-id',
          userId: 'user-1',
          organizationId: 'org-1',
          revokedAt: null,
        },
        select: { expiresAt: true },
      });
    });
  });

  describe('rotate', () => {
    it('conditionally revokes the old key and creates the replacement inside one transaction', async () => {
      const data = {
        name: 'rotated',
        hashedKey: 'hash-new',
        prefix: 'pm_live_abcd',
        expiresAt: null,
      };

      const result = await repository.rotate('old-key-id', 'user-1', 'org-1', data);

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(tx.apiKey.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'old-key-id',
          userId: 'user-1',
          organizationId: 'org-1',
          revokedAt: null,
        },
        data: { revokedAt: expect.any(Date) },
      });
      expect(tx.apiKey.create).toHaveBeenCalledWith({
        data: {
          ...data,
          userId: 'user-1',
          organizationId: 'org-1',
        },
      });
      expect(result).toEqual({ id: 'new-key-id' });
      expect(tx.apiKey.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
        tx.apiKey.create.mock.invocationCallOrder[0],
      );
    });

    it('creates no replacement when the key is already revoked', async () => {
      tx.apiKey.updateMany.mockResolvedValue({ count: 0 });

      const result = await repository.rotate('old-key-id', 'user-1', 'org-1', {
        name: 'rotated',
        hashedKey: 'hash-new',
        prefix: 'pm_live_abcd',
        expiresAt: null,
      });

      expect(result).toBeNull();
      expect(tx.apiKey.create).not.toHaveBeenCalled();
      // The transaction still completes; the conditional revoke simply matched
      // no active row.
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    });

    it('propagates a replacement-creation failure so the transaction can roll back', async () => {
      tx.apiKey.create.mockRejectedValue(new Error('insert failed'));

      await expect(
        repository.rotate('old-key-id', 'user-1', 'org-1', {
          name: 'rotated',
          hashedKey: 'hash-new',
          prefix: 'pm_live_abcd',
          expiresAt: null,
        }),
      ).rejects.toThrow('insert failed');

      // Both writes were attempted through the transaction client, so Prisma
      // rolls back the revocation when the insert fails.
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(tx.apiKey.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.apiKey.create).toHaveBeenCalledTimes(1);
    });
  });
});
