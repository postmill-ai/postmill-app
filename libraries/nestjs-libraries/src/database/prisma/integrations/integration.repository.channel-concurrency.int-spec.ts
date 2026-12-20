import { inject } from 'vitest';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { QuotaExceededException } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/quota.exception';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { IntegrationRepository } from './integration.repository';

function makeRepository(prisma: any, transactionRepo?: any) {
  return new IntegrationRepository(
    new PrismaRepository<'integration'>(prisma as unknown as PrismaService),
    new PrismaRepository<'post'>(prisma as unknown as PrismaService),
    new PrismaRepository<'plugs'>(prisma as unknown as PrismaService),
    new PrismaRepository<'mentions'>(prisma as unknown as PrismaService),
    transactionRepo ?? new PrismaTransaction(prisma as unknown as PrismaService)
  );
}

/**
 * Pause the transaction on its first integration read/write so a concurrent
 * delete/connect can run deterministically between the refresh's first DB
 * statement and its write. Hooks both `findUnique` (pre-fix unlocked pre-read)
 * and `update` (conditional fast path) so the same test covers either shape.
 */
function makePausableTransaction(
  prisma: any,
  onPaused: () => void,
  resume: Promise<void>
) {
  let paused = false;
  const pauseOnce = async () => {
    if (paused) return;
    paused = true;
    onPaused();
    await resume;
  };
  return {
    model: {
      $transaction: (work: (tx: any) => unknown, options?: any) =>
        prisma.$transaction(async (tx: any) => {
          const integration = new Proxy(tx.integration, {
            get(target, prop) {
              if (prop === 'findUnique') {
                return async (...args: any[]) => {
                  const result = await (target as any).findUnique(...args);
                  await pauseOnce();
                  return result;
                };
              }
              if (prop === 'update') {
                return async (...args: any[]) => {
                  await pauseOnce();
                  return (target as any).update(...args);
                };
              }
              const value = (target as any)[prop];
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
          const wrapped = new Proxy(tx, {
            get(target, prop) {
              if (prop === 'integration') return integration;
              const value = (target as any)[prop];
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
          return work(wrapped);
        }, options),
    },
  };
}


/**
 * Token rotation / cookie re-auth path: identifies the existing target row so
 * a concurrent delete or rename is a no-op instead of a locked upsert.
 */
function refreshIntegration(
  repository: IntegrationRepository,
  organizationId: string,
  internalId: string,
  integrationId: string,
  token = 'rotated-token',
  refreshToken = 'rotated-refresh'
) {
  return repository.createOrUpdateIntegration(
    undefined,
    false,
    organizationId,
    internalId,
    undefined,
    'social',
    internalId,
    'test',
    token,
    refreshToken,
    3600,
    undefined,
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    integrationId
  );
}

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

  it('stores fresh extension cookies and clears refreshNeeded for a flagged channel', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = makeRepository(prisma);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `channel-extension-refresh-org-${suffix}`;
    const channelId = `channel-extension-refresh-${suffix}`;
    const cookies = JSON.stringify({ auth_token: 'fresh-cookie' });
    const encryptedCookies = AuthService.fixedEncryption(cookies);

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'Extension refresh org' },
      });
      await prisma.subscription.create({
        data: {
          organizationId,
          subscriptionTier: 'STARTER',
          totalChannels: 1,
        },
      });
      await prisma.integration.create({
        data: {
          id: channelId,
          internalId: channelId,
          organizationId,
          name: 'Skool',
          providerIdentifier: 'skool',
          type: 'social',
          token: 'old-token',
          disabled: false,
          refreshNeeded: true,
          customInstanceDetails: 'enc:stale-cookies',
        },
      });

      // Extension re-auth omits the refresh-only target id so a flagged row
      // takes the locked admission path that clears refreshNeeded.
      await expect(
        repository.createOrUpdateIntegration(
          undefined,
          false,
          organizationId,
          'Skool',
          undefined,
          'social',
          channelId,
          'skool',
          'fresh-access-token',
          '',
          3600,
          undefined,
          false,
          undefined,
          undefined,
          encryptedCookies,
          undefined,
          undefined,
          undefined,
          undefined
        )
      ).resolves.toMatchObject({ id: channelId });

      const repaired = await prisma.integration.findUniqueOrThrow({
        where: { id: channelId },
      });
      expect(repaired.refreshNeeded).toBe(false);
      expect(repaired.customInstanceDetails).toBe(encryptedCookies);
      expect(AuthService.fixedDecryption(repaired.token)).toBe(
        'fresh-access-token'
      );
      expect(
        await prisma.integration.count({
          where: {
            organizationId,
            deletedAt: null,
            refreshNeeded: false,
          },
        })
      ).toBe(1);
    } finally {
      delete process.env.STRIPE_PUBLISHABLE_KEY;
      await prisma.organization
        .delete({ where: { id: organizationId } })
        .catch(() => undefined);
      await prisma.$disconnect();
    }
  });

  it('does not revive a channel deleted concurrently during a live-row refresh or bypass the channel cap', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
    const prisma = getTestPrisma(inject('dbUrl'));
    const refreshPrisma = getTestPrisma(inject('dbUrl'));
    const repository = makeRepository(prisma);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `channel-refresh-delete-org-${suffix}`;
    const channelId = `channel-refresh-${suffix}`;
    const replacementId = `channel-replacement-${suffix}`;

    let releaseRefresh: (() => void) | undefined;
    const resume = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let markPaused: (() => void) | undefined;
    const paused = new Promise<void>((resolve) => {
      markPaused = resolve;
    });
    const refreshRepository = makeRepository(
      refreshPrisma,
      makePausableTransaction(refreshPrisma, () => markPaused?.(), resume)
    );
    let refreshOutcome: Promise<{ value?: unknown; error?: unknown }> | undefined;

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'Refresh delete concurrency org' },
      });
      await prisma.subscription.create({
        data: {
          organizationId,
          subscriptionTier: 'STARTER',
          totalChannels: 1,
        },
      });
      await prisma.integration.create({
        data: {
          id: channelId,
          internalId: channelId,
          organizationId,
          name: channelId,
          providerIdentifier: 'test',
          type: 'social',
          token: 'old-token',
          disabled: false,
          refreshNeeded: false,
        },
      });

      refreshOutcome = refreshIntegration(
        refreshRepository,
        organizationId,
        channelId,
        channelId
      ).then(
        (value) => ({ value }),
        (error) => ({ error })
      );

      await paused;

      // While the refresh is in flight: delete the live channel and use the
      // freed slot for a new channel.
      await repository.deleteChannel(organizationId, channelId);
      await repository.createOrUpdateIntegration(
        undefined,
        false,
        organizationId,
        replacementId,
        undefined,
        'social',
        replacementId,
        'test',
        'replacement-token'
      );

      releaseRefresh?.();

      const outcome = await refreshOutcome;
      expect(outcome.error).toBeUndefined();
      expect(outcome.value).toBeNull();

      const [deletedChannel, liveChannels] = await Promise.all([
        prisma.integration.findUniqueOrThrow({ where: { id: channelId } }),
        prisma.integration.findMany({
          where: {
            organizationId,
            deletedAt: null,
            refreshNeeded: false,
          },
          orderBy: { id: 'asc' },
        }),
      ]);
      expect(deletedChannel.deletedAt).not.toBeNull();
      expect(liveChannels.map((channel) => channel.internalId)).toEqual([
        replacementId,
      ]);
    } finally {
      releaseRefresh?.();
      await refreshOutcome;
      delete process.env.STRIPE_PUBLISHABLE_KEY;
      await prisma.organization
        .delete({ where: { id: organizationId } })
        .catch(() => undefined);
      await prisma.$disconnect();
      await refreshPrisma.$disconnect();
    }
  });

  it('does not recreate a concurrently renamed channel row or bypass the channel cap on refresh', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
    const prisma = getTestPrisma(inject('dbUrl'));
    const refreshPrisma = getTestPrisma(inject('dbUrl'));
    const repository = makeRepository(prisma);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `channel-refresh-rename-org-${suffix}`;
    const channelId = `channel-refresh-renamed-${suffix}`;
    const renamedInternalId = `channel-renamed-${suffix}`;
    const replacementId = `channel-replacement-${suffix}`;

    let releaseRefresh: (() => void) | undefined;
    const resume = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let markPaused: (() => void) | undefined;
    const paused = new Promise<void>((resolve) => {
      markPaused = resolve;
    });
    const refreshRepository = makeRepository(
      refreshPrisma,
      makePausableTransaction(refreshPrisma, () => markPaused?.(), resume)
    );
    let refreshOutcome: Promise<{ value?: unknown; error?: unknown }> | undefined;

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'Refresh rename concurrency org' },
      });
      await prisma.subscription.create({
        data: {
          organizationId,
          subscriptionTier: 'STARTER',
          totalChannels: 1,
        },
      });
      await prisma.integration.create({
        data: {
          id: channelId,
          internalId: channelId,
          organizationId,
          name: channelId,
          providerIdentifier: 'test',
          type: 'social',
          token: 'old-token',
          disabled: false,
          refreshNeeded: false,
        },
      });

      refreshOutcome = refreshIntegration(
        refreshRepository,
        organizationId,
        channelId,
        channelId
      ).then(
        (value) => ({ value }),
        (error) => ({ error })
      );

      await paused;

      // While the refresh is in flight: delete + rename the old row, then
      // connect a new channel into the freed slot.
      await repository.deleteChannel(organizationId, channelId);
      await prisma.integration.update({
        where: { id: channelId },
        data: { internalId: renamedInternalId },
      });
      await repository.createOrUpdateIntegration(
        undefined,
        false,
        organizationId,
        replacementId,
        undefined,
        'social',
        replacementId,
        'test',
        'replacement-token'
      );

      releaseRefresh?.();

      const outcome = await refreshOutcome;
      expect(outcome.error).toBeUndefined();
      expect(outcome.value).toBeNull();

      const [renamedChannel, recreated, liveChannels] = await Promise.all([
        prisma.integration.findUniqueOrThrow({ where: { id: channelId } }),
        prisma.integration.findUnique({
          where: {
            organizationId_internalId: {
              organizationId,
              internalId: channelId,
            },
          },
        }),
        prisma.integration.findMany({
          where: {
            organizationId,
            deletedAt: null,
            refreshNeeded: false,
          },
          orderBy: { id: 'asc' },
        }),
      ]);
      expect(renamedChannel.deletedAt).not.toBeNull();
      expect(renamedChannel.internalId).toBe(renamedInternalId);
      expect(recreated).toBeNull();
      expect(liveChannels.map((channel) => channel.internalId)).toEqual([
        replacementId,
      ]);
    } finally {
      releaseRefresh?.();
      await refreshOutcome;
      delete process.env.STRIPE_PUBLISHABLE_KEY;
      await prisma.organization
        .delete({ where: { id: organizationId } })
        .catch(() => undefined);
      await prisma.$disconnect();
      await refreshPrisma.$disconnect();
    }
  });
  it('does not revive a concurrently deleted channel during refresh when the org has channel headroom', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
    const prisma = getTestPrisma(inject('dbUrl'));
    const refreshPrisma = getTestPrisma(inject('dbUrl'));
    const repository = makeRepository(prisma);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `channel-refresh-delete-headroom-org-${suffix}`;
    const channelId = `channel-refresh-headroom-${suffix}`;

    let releaseRefresh: (() => void) | undefined;
    const resume = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let markPaused: (() => void) | undefined;
    const paused = new Promise<void>((resolve) => {
      markPaused = resolve;
    });
    const refreshRepository = makeRepository(
      refreshPrisma,
      makePausableTransaction(refreshPrisma, () => markPaused?.(), resume)
    );
    let refreshOutcome: Promise<{ value?: unknown; error?: unknown }> | undefined;

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'Refresh delete headroom org' },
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
          id: channelId,
          internalId: channelId,
          organizationId,
          name: channelId,
          providerIdentifier: 'test',
          type: 'social',
          token: 'old-token',
          disabled: false,
          refreshNeeded: false,
        },
      });

      refreshOutcome = refreshIntegration(
        refreshRepository,
        organizationId,
        channelId,
        channelId
      ).then(
        (value) => ({ value }),
        (error) => ({ error })
      );

      await paused;

      // Delete the channel while the refresh is in flight; the freed slot is
      // left empty so the org is below its cap when the refresh resumes.
      await repository.deleteChannel(organizationId, channelId);

      releaseRefresh?.();

      const outcome = await refreshOutcome;
      expect(outcome.error).toBeUndefined();
      expect(outcome.value).toBeNull();

      const [deletedChannel, liveChannels, allChannels] = await Promise.all([
        prisma.integration.findUniqueOrThrow({ where: { id: channelId } }),
        prisma.integration.findMany({
          where: {
            organizationId,
            deletedAt: null,
            refreshNeeded: false,
          },
        }),
        prisma.integration.findMany({ where: { organizationId } }),
      ]);
      expect(deletedChannel.deletedAt).not.toBeNull();
      expect(deletedChannel.token).toBe('old-token');
      expect(liveChannels).toEqual([]);
      expect(allChannels).toHaveLength(1);
    } finally {
      releaseRefresh?.();
      await refreshOutcome;
      delete process.env.STRIPE_PUBLISHABLE_KEY;
      await prisma.organization
        .delete({ where: { id: organizationId } })
        .catch(() => undefined);
      await prisma.$disconnect();
      await refreshPrisma.$disconnect();
    }
  });

  it('does not recreate a concurrently deleted and renamed channel during refresh when the org has channel headroom', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
    const prisma = getTestPrisma(inject('dbUrl'));
    const refreshPrisma = getTestPrisma(inject('dbUrl'));
    const repository = makeRepository(prisma);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `channel-refresh-delete-rename-headroom-org-${suffix}`;
    const channelId = `channel-refresh-headroom-${suffix}`;
    const renamedInternalId = `channel-renamed-${suffix}`;

    let releaseRefresh: (() => void) | undefined;
    const resume = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let markPaused: (() => void) | undefined;
    const paused = new Promise<void>((resolve) => {
      markPaused = resolve;
    });
    const refreshRepository = makeRepository(
      refreshPrisma,
      makePausableTransaction(refreshPrisma, () => markPaused?.(), resume)
    );
    let refreshOutcome: Promise<{ value?: unknown; error?: unknown }> | undefined;

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'Refresh delete rename headroom org' },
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
          id: channelId,
          internalId: channelId,
          organizationId,
          name: channelId,
          providerIdentifier: 'test',
          type: 'social',
          token: 'old-token',
          disabled: false,
          refreshNeeded: false,
        },
      });

      refreshOutcome = refreshIntegration(
        refreshRepository,
        organizationId,
        channelId,
        channelId
      ).then(
        (value) => ({ value }),
        (error) => ({ error })
      );

      await paused;

      // Delete + rename the row while the refresh is in flight, leaving the
      // freed slot empty (the org is below its cap when the refresh resumes).
      await repository.deleteChannel(organizationId, channelId);
      await prisma.integration.update({
        where: { id: channelId },
        data: { internalId: renamedInternalId },
      });

      releaseRefresh?.();

      const outcome = await refreshOutcome;
      expect(outcome.error).toBeUndefined();
      expect(outcome.value).toBeNull();

      const [renamedChannel, recreated, liveChannels, allChannels] =
        await Promise.all([
          prisma.integration.findUniqueOrThrow({ where: { id: channelId } }),
          prisma.integration.findUnique({
            where: {
              organizationId_internalId: {
                organizationId,
                internalId: channelId,
              },
            },
          }),
          prisma.integration.findMany({
            where: {
              organizationId,
              deletedAt: null,
              refreshNeeded: false,
            },
          }),
          prisma.integration.findMany({ where: { organizationId } }),
        ]);
      expect(renamedChannel.deletedAt).not.toBeNull();
      expect(renamedChannel.internalId).toBe(renamedInternalId);
      expect(renamedChannel.token).toBe('old-token');
      expect(recreated).toBeNull();
      expect(liveChannels).toEqual([]);
      expect(allChannels).toHaveLength(1);
    } finally {
      releaseRefresh?.();
      await refreshOutcome;
      delete process.env.STRIPE_PUBLISHABLE_KEY;
      await prisma.organization
        .delete({ where: { id: organizationId } })
        .catch(() => undefined);
      await prisma.$disconnect();
      await refreshPrisma.$disconnect();
    }
  });
});
