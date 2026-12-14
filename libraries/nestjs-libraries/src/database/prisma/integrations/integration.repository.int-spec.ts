import { inject } from 'vitest';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { IntegrationRepository } from './integration.repository';

describe('IntegrationRepository.updateIntegration (integration)', () => {
  it('rolls back post and channel changes when installing the replacement fails', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new IntegrationRepository(
      new PrismaRepository<'integration'>(prisma as unknown as PrismaService),
      new PrismaRepository<'post'>(prisma as unknown as PrismaService),
      new PrismaRepository<'plugs'>(prisma as unknown as PrismaService),
      new PrismaRepository<'mentions'>(prisma as unknown as PrismaService),
      new PrismaTransaction(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `replacement-org-${suffix}`;
    const replacementId = `replacement-${suffix}`;
    const previousId = `previous-${suffix}`;
    const previousInternalId = `page-${suffix}`;
    const stagedInternalId = `staged-${suffix}`;
    const group = `group-${suffix}`;

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'Page replacement test org' },
      });
      await prisma.integration.create({
        data: {
          id: replacementId,
          organizationId,
          internalId: stagedInternalId,
          name: 'Replacement channel',
          providerIdentifier: 'test-provider',
          type: 'social',
          token: 'replacement-token',
          inBetweenSteps: true,
        },
      });
      await prisma.integration.create({
        data: {
          id: previousId,
          organizationId,
          internalId: previousInternalId,
          name: 'Previous channel',
          providerIdentifier: 'test-provider',
          type: 'social',
          token: 'previous-token',
        },
      });
      await prisma.post.create({
        data: {
          organizationId,
          integrationId: replacementId,
          content: 'Already scheduled',
          group,
        },
      });

      // A missing provider configuration makes the final replacement update
      // fail after the post soft-delete and the previous-channel rename.
      await expect(
        repository.updateIntegration(replacementId, {
          organizationId,
          internalId: previousInternalId,
          name: 'Replacement channel',
          providerConfigId: `missing-provider-config-${suffix}`,
        }),
      ).rejects.toThrow();

      const [replacement, previous, post] = await Promise.all([
        prisma.integration.findUniqueOrThrow({ where: { id: replacementId } }),
        prisma.integration.findUniqueOrThrow({ where: { id: previousId } }),
        prisma.post.findFirstOrThrow({ where: { organizationId, group } }),
      ]);

      expect(replacement.internalId).toBe(stagedInternalId);
      expect(replacement.inBetweenSteps).toBe(true);
      expect(replacement.providerConfigId).toBeNull();
      expect(previous.internalId).toBe(previousInternalId);
      expect(previous.deletedAt).toBeNull();
      expect(post.deletedAt).toBeNull();
    } finally {
      await prisma.post
        .deleteMany({ where: { organizationId } })
        .catch(() => undefined);
      await prisma.integration
        .deleteMany({ where: { organizationId } })
        .catch(() => undefined);
      await prisma.organization
        .delete({ where: { id: organizationId } })
        .catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});
