import { inject } from 'vitest';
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
});
