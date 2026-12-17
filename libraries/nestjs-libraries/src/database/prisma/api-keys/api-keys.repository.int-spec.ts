import { inject } from 'vitest';
import { NotFoundException } from '@nestjs/common';
import * as crypto from 'crypto';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { ApiKeysRepository } from './api-keys.repository';
import { ApiKeysService } from './api-keys.service';

const sha256 = (value: string) =>
  crypto.createHash('sha256').update(value).digest('hex');

describe('ApiKeysRepository (integration)', () => {
  it('leaves the old key valid when the replacement insert fails', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new ApiKeysRepository(prisma as unknown as PrismaService);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `apikey-org-${suffix}`;
    const userId = `apikey-user-${suffix}`;

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'API key rotation test org' },
      });
      await prisma.user.create({
        data: {
          id: userId,
          email: `${suffix}@example.test`,
          providerName: 'LOCAL',
        },
      });

      const oldKey = await repository.create({
        organizationId,
        userId,
        name: 'old',
        hashedKey: `hash-old-${suffix}`,
        prefix: 'pm_live_old',
        expiresAt: null,
      });
      await repository.create({
        organizationId,
        userId,
        name: 'existing',
        hashedKey: `hash-existing-${suffix}`,
        prefix: 'pm_live_existing',
        expiresAt: null,
      });

      // Reusing an existing hashedKey violates the unique constraint after the
      // revocation update has run. The transaction must roll that update back.
      await expect(
        repository.rotate(oldKey.id, userId, organizationId, {
          name: 'rotated',
          hashedKey: `hash-existing-${suffix}`,
          prefix: 'pm_live_new',
          expiresAt: null,
        }),
      ).rejects.toThrow();

      const reread = await prisma.apiKey.findUnique({ where: { id: oldKey.id } });
      expect(reread?.revokedAt).toBeNull();
      expect(await prisma.apiKey.count({ where: { organizationId } })).toBe(2);
    } finally {
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.user.deleteMany({ where: { id: userId } });
      await prisma.$disconnect();
    }
  });

  it('revokes the old key and returns a usable replacement on success', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new ApiKeysRepository(prisma as unknown as PrismaService);
    const service = new ApiKeysService(repository);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `apikey-org-${suffix}`;
    const userId = `apikey-user-${suffix}`;

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'API key rotation test org' },
      });
      await prisma.user.create({
        data: {
          id: userId,
          email: `${suffix}@example.test`,
          providerName: 'LOCAL',
        },
      });
      await prisma.userOrganization.create({
        data: { userId, organizationId },
      });

      const oldKey = await repository.create({
        organizationId,
        userId,
        name: 'old',
        hashedKey: `hash-old-${suffix}`,
        prefix: 'pm_live_old',
        expiresAt: null,
      });

      const result = await service.rotateKey(oldKey.id, userId, organizationId, 'rotated');

      const previous = await prisma.apiKey.findUnique({ where: { id: oldKey.id } });
      expect(previous?.revokedAt).not.toBeNull();

      const active = await service.findActiveByHash(sha256(result.plaintext));
      expect(active?.id).toBeDefined();
      expect(active?.id).not.toBe(oldKey.id);
      expect(active?.name).toBe('rotated');

      // The revoked credential no longer authenticates.
      expect(await service.findActiveByHash(`hash-old-${suffix}`)).toBeNull();
    } finally {
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.user.deleteMany({ where: { id: userId } });
      await prisma.$disconnect();
    }
  });

  it('refuses to rotate an already revoked key and creates no replacement', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new ApiKeysRepository(prisma as unknown as PrismaService);
    const service = new ApiKeysService(repository);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `apikey-org-${suffix}`;
    const userId = `apikey-user-${suffix}`;

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'API key rotation test org' },
      });
      await prisma.user.create({
        data: {
          id: userId,
          email: `${suffix}@example.test`,
          providerName: 'LOCAL',
        },
      });

      const oldKey = await repository.create({
        organizationId,
        userId,
        name: 'old',
        hashedKey: `hash-old-${suffix}`,
        prefix: 'pm_live_old',
        expiresAt: null,
      });
      await service.revokeKey(oldKey.id, userId, organizationId);
      const before = await prisma.apiKey.count({ where: { organizationId } });

      await expect(
        service.rotateKey(oldKey.id, userId, organizationId, 'rotated'),
      ).rejects.toBeInstanceOf(NotFoundException);

      const previous = await prisma.apiKey.findUnique({ where: { id: oldKey.id } });
      expect(previous?.revokedAt).not.toBeNull();
      expect(await prisma.apiKey.count({ where: { organizationId } })).toBe(before);
    } finally {
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.user.deleteMany({ where: { id: userId } });
      await prisma.$disconnect();
    }
  });

  it('revokes an owned key idempotently across retries', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new ApiKeysRepository(prisma as unknown as PrismaService);
    const service = new ApiKeysService(repository);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `apikey-org-${suffix}`;
    const userId = `apikey-user-${suffix}`;

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'API key revoke test org' },
      });
      await prisma.user.create({
        data: {
          id: userId,
          email: `${suffix}@example.test`,
          providerName: 'LOCAL',
        },
      });

      const key = await repository.create({
        organizationId,
        userId,
        name: 'key',
        hashedKey: `hash-${suffix}`,
        prefix: 'pm_live_test',
        expiresAt: null,
      });

      await service.revokeKey(key.id, userId, organizationId);
      const afterFirst = await prisma.apiKey.findUnique({ where: { id: key.id } });
      expect(afterFirst?.revokedAt).not.toBeNull();

      await expect(
        service.revokeKey(key.id, userId, organizationId),
      ).resolves.toBeDefined();

      const afterRetry = await prisma.apiKey.findUnique({ where: { id: key.id } });
      expect(afterRetry?.revokedAt).toEqual(afterFirst?.revokedAt);
    } finally {
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.user.deleteMany({ where: { id: userId } });
      await prisma.$disconnect();
    }
  });

  it('answers 404 for a missing or foreign key without changing it', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new ApiKeysRepository(prisma as unknown as PrismaService);
    const service = new ApiKeysService(repository);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `apikey-org-${suffix}`;
    const ownerId = `apikey-owner-${suffix}`;
    const otherUserId = `apikey-other-${suffix}`;

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'API key revoke scope test org' },
      });
      await prisma.user.createMany({
        data: [
          {
            id: ownerId,
            email: `owner-${suffix}@example.test`,
            providerName: 'LOCAL',
          },
          {
            id: otherUserId,
            email: `other-${suffix}@example.test`,
            providerName: 'LOCAL',
          },
        ],
      });

      const key = await repository.create({
        organizationId,
        userId: ownerId,
        name: 'key',
        hashedKey: `hash-${suffix}`,
        prefix: 'pm_live_test',
        expiresAt: null,
      });

      await expect(
        service.revokeKey(key.id, otherUserId, organizationId),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        service.revokeKey(`missing-${suffix}`, ownerId, organizationId),
      ).rejects.toBeInstanceOf(NotFoundException);

      const reread = await prisma.apiKey.findUnique({ where: { id: key.id } });
      expect(reread?.revokedAt).toBeNull();
    } finally {
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.user.deleteMany({ where: { id: { in: [ownerId, otherUserId] } } });
      await prisma.$disconnect();
    }
  });

  it('allows exactly one of two concurrent rotations to succeed', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new ApiKeysRepository(prisma as unknown as PrismaService);
    const service = new ApiKeysService(repository);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `apikey-org-${suffix}`;
    const userId = `apikey-user-${suffix}`;

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'API key rotation test org' },
      });
      await prisma.user.create({
        data: {
          id: userId,
          email: `${suffix}@example.test`,
          providerName: 'LOCAL',
        },
      });

      const oldKey = await repository.create({
        organizationId,
        userId,
        name: 'old',
        hashedKey: `hash-old-${suffix}`,
        prefix: 'pm_live_old',
        expiresAt: null,
      });

      const results = await Promise.allSettled([
        service.rotateKey(oldKey.id, userId, organizationId, 'rotated-a'),
        service.rotateKey(oldKey.id, userId, organizationId, 'rotated-b'),
      ]);

      const fulfilled = results.filter(
        (result): result is PromiseFulfilledResult<{ plaintext: string; prefix: string; name: string }> =>
          result.status === 'fulfilled',
      );
      const rejected = results.filter(
        (result): result is PromiseRejectedResult => result.status === 'rejected',
      );
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason).toBeInstanceOf(NotFoundException);

      const previous = await prisma.apiKey.findUnique({ where: { id: oldKey.id } });
      expect(previous?.revokedAt).not.toBeNull();

      // Exactly one live replacement exists; the losing request never created an
      // orphaned credential.
      const replacements = await prisma.apiKey.findMany({
        where: { organizationId, revokedAt: null, id: { not: oldKey.id } },
      });
      expect(replacements).toHaveLength(1);
      expect(replacements[0].name).toBe(fulfilled[0].value.name);
      expect(await prisma.apiKey.count({ where: { organizationId } })).toBe(2);
    } finally {
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.user.deleteMany({ where: { id: userId } });
      await prisma.$disconnect();
    }
  });
});
