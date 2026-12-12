import { inject } from 'vitest';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { QuotaExceededException } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/quota.exception';
import { IntegrationRepository } from './integration.repository';

describe('IntegrationRepository channel admission (integration)', () => {
  it('enables at most one of two concurrent channels into the last free slot', async () => {
    process.env.PAYPAL_CLIENT_ID = 'test-client';
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new IntegrationRepository(
      new PrismaRepository<'integration'>(prisma as unknown as PrismaService),
      new PrismaRepository<'post'>(prisma as unknown as PrismaService),
      new PrismaRepository<'plugs'>(prisma as unknown as PrismaService),
      new PrismaRepository<'mentions'>(prisma as unknown as PrismaService),
      new PrismaTransaction(prisma as unknown as PrismaService)
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `channel-concurrency-org-${suffix}`;
    const ids = {
      enabled: `channel-enabled-${suffix}`,
      first: `channel-first-${suffix}`,
      second: `channel-second-${suffix}`,
    };

    const channel = (id: string, disabled: boolean) => ({
      id,
      internalId: id,
      organizationId,
      name: id,
      providerIdentifier: 'test',
      type: 'social',
      token: 'token',
      disabled,
    });

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'Channel concurrency org' },
      });
      await prisma.integration.createMany({
        data: [
          channel(ids.enabled, false),
          channel(ids.first, true),
          channel(ids.second, true),
        ],
      });

      const attempts = await Promise.allSettled([
        repository.enableChannel(organizationId, ids.first, 2),
        repository.enableChannel(organizationId, ids.second, 2),
      ]);

      expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(1);
      const rejected = attempts.find(
        (attempt) => attempt.status === 'rejected'
      ) as PromiseRejectedResult;
      expect(rejected.reason).toBeInstanceOf(QuotaExceededException);
      expect(rejected.reason.getStatus()).toBe(402);

      expect(
        await prisma.integration.count({
          where: { organizationId, deletedAt: null, disabled: false },
        })
      ).toBe(2);
    } finally {
      delete process.env.PAYPAL_CLIENT_ID;
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });

  it('admits only one of two concurrent connects into the last free slot', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new IntegrationRepository(
      new PrismaRepository<'integration'>(prisma as unknown as PrismaService),
      new PrismaRepository<'post'>(prisma as unknown as PrismaService),
      new PrismaRepository<'plugs'>(prisma as unknown as PrismaService),
      new PrismaRepository<'mentions'>(prisma as unknown as PrismaService),
      new PrismaTransaction(prisma as unknown as PrismaService)
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `channel-connect-concurrency-org-${suffix}`;
    const existingId = `channel-existing-${suffix}`;
    const firstId = `channel-connect-first-${suffix}`;
    const secondId = `channel-connect-second-${suffix}`;

    const connect = (internalId: string) =>
      repository.createOrUpdateIntegration(
        undefined,
        false,
        organizationId,
        internalId,
        undefined,
        'social',
        internalId,
        'test',
        'token'
      );

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'Channel connect concurrency org' },
      });
      await prisma.subscription.create({
        data: {
          organizationId,
          subscriptionTier: 'STARTER',
          totalChannels: 2,
        },
      });
      await prisma.integration.create({
        data: {
          id: existingId,
          internalId: existingId,
          organizationId,
          name: existingId,
          providerIdentifier: 'test',
          type: 'social',
          token: 'token',
          disabled: false,
        },
      });

      const attempts = await Promise.allSettled([
        connect(firstId),
        connect(secondId),
      ]);

      expect(
        attempts.filter((attempt) => attempt.status === 'fulfilled')
      ).toHaveLength(1);
      const rejected = attempts.find(
        (attempt) => attempt.status === 'rejected'
      ) as PromiseRejectedResult;
      expect(rejected.reason).toBeInstanceOf(QuotaExceededException);
      expect(rejected.reason.getStatus()).toBe(402);

      expect(
        await prisma.integration.count({
          where: {
            organizationId,
            deletedAt: null,
            refreshNeeded: false,
          },
        })
      ).toBe(2);
    } finally {
      delete process.env.STRIPE_PUBLISHABLE_KEY;
      await prisma.organization
        .delete({ where: { id: organizationId } })
        .catch(() => undefined);
      await prisma.$disconnect();
    }
  });

  it('reconnects an expired channel even when the org is already at its cap', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new IntegrationRepository(
      new PrismaRepository<'integration'>(prisma as unknown as PrismaService),
      new PrismaRepository<'post'>(prisma as unknown as PrismaService),
      new PrismaRepository<'plugs'>(prisma as unknown as PrismaService),
      new PrismaRepository<'mentions'>(prisma as unknown as PrismaService),
      new PrismaTransaction(prisma as unknown as PrismaService)
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `channel-reconnect-org-${suffix}`;
    const countedA = `channel-counted-a-${suffix}`;
    const countedB = `channel-counted-b-${suffix}`;
    const expired = `channel-expired-${suffix}`;

    const channel = (
      id: string,
      refreshNeeded: boolean
    ) => ({
      id,
      internalId: id,
      organizationId,
      name: id,
      providerIdentifier: 'test',
      type: 'social',
      token: 'token',
      refreshNeeded,
    });

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'Channel reconnect org' },
      });
      await prisma.subscription.create({
        data: {
          organizationId,
          subscriptionTier: 'STARTER',
          totalChannels: 2,
        },
      });
      await prisma.integration.createMany({
        data: [
          channel(countedA, false),
          channel(countedB, false),
          channel(expired, true),
        ],
      });

      // Reconnecting the expired row moves it back into the counted population
      // (2 -> 3) at a STARTER cap of 2. It is not a new channel, so it stays
      // allowed, matching the CHANNEL gate's refresh exemption.
      await expect(
        repository.createOrUpdateIntegration(
          undefined,
          false,
          organizationId,
          expired,
          undefined,
          'social',
          expired,
          'test',
          'token'
        )
      ).resolves.toMatchObject({ id: expired });

      expect(
        await prisma.integration.count({
          where: {
            organizationId,
            deletedAt: null,
            refreshNeeded: false,
          },
        })
      ).toBe(3);
    } finally {
      delete process.env.STRIPE_PUBLISHABLE_KEY;
      await prisma.organization
        .delete({ where: { id: organizationId } })
        .catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});
