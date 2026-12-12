import { inject } from 'vitest';
import { PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { MetaCallbacksService } from './meta-callbacks.service';

describe('MetaCallbacksService.purgeChannelData (integration)', () => {
  it('deletes the channel-scoped alert rule and leaves other channels and org-wide rules', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const service = new MetaCallbacksService(
      prisma as unknown as PrismaService,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const orgId = `meta-purge-org-${suffix}`;
    const otherOrgId = `meta-purge-other-org-${suffix}`;
    const integrationId = `meta-purge-integration-${suffix}`;
    const otherIntegrationId = `meta-purge-other-integration-${suffix}`;
    const otherOrgIntegrationId = `meta-purge-other-org-integration-${suffix}`;

    try {
      await prisma.organization.createMany({
        data: [
          { id: orgId, name: 'Meta purge test org' },
          { id: otherOrgId, name: 'Meta purge other org' },
        ],
      });
      await prisma.integration.createMany({
        data: [
          {
            id: integrationId,
            internalId: `meta-purge-account-${suffix}`,
            organizationId: orgId,
            name: 'Purged channel',
            providerIdentifier: 'facebook',
            type: 'social',
            token: 'test-token',
          },
          {
            id: otherIntegrationId,
            internalId: `meta-purge-other-account-${suffix}`,
            organizationId: orgId,
            name: 'Other channel',
            providerIdentifier: 'facebook',
            type: 'social',
            token: 'test-token',
          },
          {
            id: otherOrgIntegrationId,
            internalId: `meta-purge-other-org-account-${suffix}`,
            organizationId: otherOrgId,
            name: 'Other org channel',
            providerIdentifier: 'facebook',
            type: 'social',
            token: 'test-token',
          },
        ],
      });
      const scoped = await prisma.analyticsAlertRule.create({
        data: {
          organizationId: orgId,
          integrationId,
          metric: 'views',
          comparator: 'gte',
          threshold: 100,
        },
      });
      const otherChannel = await prisma.analyticsAlertRule.create({
        data: {
          organizationId: orgId,
          integrationId: otherIntegrationId,
          metric: 'views',
          comparator: 'gte',
          threshold: 100,
        },
      });
      const orgWide = await prisma.analyticsAlertRule.create({
        data: {
          organizationId: orgId,
          integrationId: null,
          metric: 'views',
          comparator: 'gte',
          threshold: 100,
        },
      });
      const otherOrg = await prisma.analyticsAlertRule.create({
        data: {
          organizationId: otherOrgId,
          integrationId: otherOrgIntegrationId,
          metric: 'views',
          comparator: 'gte',
          threshold: 100,
        },
      });

      await service.purgeChannelData(orgId, integrationId);

      expect(await prisma.analyticsAlertRule.findUnique({ where: { id: scoped.id } })).toBeNull();
      expect(await prisma.analyticsAlertRule.findUnique({ where: { id: otherChannel.id } })).not.toBeNull();
      expect(await prisma.analyticsAlertRule.findUnique({ where: { id: orgWide.id } })).not.toBeNull();
      expect(await prisma.analyticsAlertRule.findUnique({ where: { id: otherOrg.id } })).not.toBeNull();
      expect(
        await prisma.integration.findUnique({ where: { id: integrationId } }),
      ).toMatchObject({ deletedAt: expect.any(Date), token: '' });
    } finally {
      await prisma.analyticsAlertRule.deleteMany({
        where: { organizationId: { in: [orgId, otherOrgId] } },
      });
      await prisma.integration.deleteMany({
        where: { organizationId: { in: [orgId, otherOrgId] } },
      });
      await prisma.organization.deleteMany({ where: { id: { in: [orgId, otherOrgId] } } });
      await prisma.$disconnect();
    }
  });
});
