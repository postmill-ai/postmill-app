import { inject } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { AnalyticsRepository } from '@postmill-ai/nestjs-libraries/database/prisma/analytics/analytics.repository';
import { BackfillService } from '@postmill-ai/nestjs-libraries/database/seeds/backfill.service';
import { IntegrationRepository } from './integration.repository';

function makeRepository(prisma: PrismaClient) {
  return new IntegrationRepository(
    new PrismaRepository<'integration'>(prisma as unknown as PrismaService),
    new PrismaRepository<'post'>(prisma as unknown as PrismaService),
    new PrismaRepository<'plugs'>(prisma as unknown as PrismaService),
    new PrismaRepository<'mentions'>(prisma as unknown as PrismaService),
    new PrismaTransaction(prisma as unknown as PrismaService),
  );
}

function makeAnalyticsRepository(prisma: PrismaClient) {
  return new AnalyticsRepository(
    new PrismaRepository<'analyticsSnapshot'>(prisma as unknown as PrismaService),
    new PrismaRepository<'postAnalyticsSnapshot'>(prisma as unknown as PrismaService),
    new PrismaRepository<'integration'>(prisma as unknown as PrismaService),
    new PrismaRepository<'post'>(prisma as unknown as PrismaService),
    new PrismaRepository<'analyticsAnomaly'>(prisma as unknown as PrismaService),
    prisma as unknown as PrismaService,
  );
}

async function cleanup(prisma: PrismaClient, organizationId: string) {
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

describe('IntegrationRepository.updateIntegration (integration)', () => {
  it('keeps every post and the channel live when the same page is re-selected', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = makeRepository(prisma);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `refresh-org-${suffix}`;
    const integrationId = `refresh-${suffix}`;
    const internalId = `page-${suffix}`;
    const group = `group-${suffix}`;

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'Page refresh test org' },
      });
      await prisma.integration.create({
        data: {
          id: integrationId,
          organizationId,
          internalId,
          name: 'Existing channel',
          providerIdentifier: 'test-provider',
          type: 'social',
          token: 'old-token',
          inBetweenSteps: true,
          refreshNeeded: true,
        },
      });
      await prisma.post.create({
        data: {
          organizationId,
          integrationId,
          content: 'Scheduled before refresh',
          group,
        },
      });

      await repository.updateIntegration(integrationId, {
        organizationId,
        internalId,
        name: 'Existing channel',
        inBetweenSteps: false,
        token: 'new-token',
      });

      const [integration, post] = await Promise.all([
        prisma.integration.findUniqueOrThrow({ where: { id: integrationId } }),
        prisma.post.findFirstOrThrow({ where: { organizationId, group } }),
      ]);

      expect(integration.deletedAt).toBeNull();
      expect(integration.disabled).toBe(false);
      expect(integration.inBetweenSteps).toBe(false);
      expect(integration.internalId).toBe(internalId);
      expect(post.integrationId).toBe(integrationId);
      expect(post.deletedAt).toBeNull();
    } finally {
      await cleanup(prisma, organizationId);
    }
  });

  it('moves the previous channel posts to the replacement and leaves both post sets live', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = makeRepository(prisma);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `replacement-org-${suffix}`;
    const replacementId = `replacement-${suffix}`;
    const previousId = `previous-${suffix}`;
    const pageInternalId = `page-${suffix}`;
    const stagedInternalId = `staged-${suffix}`;
    const previousGroup = `previous-group-${suffix}`;
    const replacementGroup = `replacement-group-${suffix}`;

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
          internalId: pageInternalId,
          name: 'Previous channel',
          providerIdentifier: 'test-provider',
          type: 'social',
          token: 'previous-token',
        },
      });
      const previousPost = await prisma.post.create({
        data: {
          organizationId,
          integrationId: previousId,
          content: 'Scheduled on the previous channel',
          group: previousGroup,
        },
      });
      await prisma.post.create({
        data: {
          organizationId,
          integrationId: replacementId,
          content: 'Already scheduled on the replacement',
          group: replacementGroup,
        },
      });
      await prisma.socialComment.create({
        data: {
          organizationId,
          postId: previousPost.id,
          integrationId: previousId,
          platformCommentId: `comment-${suffix}`,
          authorId: 'author-1',
          authorName: 'Commenter',
          content: 'A comment on the previous channel post',
          platformCreatedAt: new Date(),
        },
      });
      await prisma.postAnalyticsSnapshot.create({
        data: {
          organizationId,
          postId: previousPost.id,
          integrationId: previousId,
          metric: 'likes',
          value: 3,
          date: new Date(),
        },
      });

      await repository.updateIntegration(replacementId, {
        organizationId,
        internalId: pageInternalId,
        name: 'Replacement channel',
        inBetweenSteps: false,
      });

      const [replacement, previous, posts, comments, snapshots] =
        await Promise.all([
          prisma.integration.findUniqueOrThrow({ where: { id: replacementId } }),
          prisma.integration.findUniqueOrThrow({ where: { id: previousId } }),
          prisma.post.findMany({ where: { organizationId } }),
          prisma.socialComment.findMany({ where: { organizationId } }),
          prisma.postAnalyticsSnapshot.findMany({ where: { organizationId } }),
        ]);
      const movedPost = posts.find((p) => p.group === previousGroup);
      const replacementPost = posts.find((p) => p.group === replacementGroup);

      expect(replacement.deletedAt).toBeNull();
      expect(replacement.internalId).toBe(pageInternalId);
      expect(replacement.inBetweenSteps).toBe(false);
      expect(previous.deletedAt).not.toBeNull();
      expect(previous.internalId).toMatch(/^deleted_/);
      expect(movedPost?.integrationId).toBe(replacementId);
      expect(movedPost?.deletedAt).toBeNull();
      expect(replacementPost?.integrationId).toBe(replacementId);
      expect(replacementPost?.deletedAt).toBeNull();
      // Per-post rows move with the post so the next comment sync and the
      // channel analytics queries do not re-create or split them.
      expect(comments).toHaveLength(1);
      expect(comments[0].integrationId).toBe(replacementId);
      expect(snapshots).toHaveLength(1);
      expect(snapshots[0].integrationId).toBe(replacementId);
    } finally {
      await cleanup(prisma, organizationId);
    }
  });

  it('rolls back post and channel changes when installing the replacement fails', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = makeRepository(prisma);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `rollback-org-${suffix}`;
    const replacementId = `replacement-${suffix}`;
    const previousId = `previous-${suffix}`;
    const previousInternalId = `page-${suffix}`;
    const stagedInternalId = `staged-${suffix}`;
    const previousGroup = `previous-group-${suffix}`;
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
      await prisma.post.create({
        data: {
          organizationId,
          integrationId: previousId,
          content: 'Scheduled on the previous channel',
          group: previousGroup,
        },
      });

      // A missing provider configuration makes the final replacement update
      // fail after the post reassignment and the previous-channel rename.
      await expect(
        repository.updateIntegration(replacementId, {
          organizationId,
          internalId: previousInternalId,
          name: 'Replacement channel',
          providerConfigId: `missing-provider-config-${suffix}`,
        }),
      ).rejects.toThrow();

      const [replacement, previous, posts] = await Promise.all([
        prisma.integration.findUniqueOrThrow({ where: { id: replacementId } }),
        prisma.integration.findUniqueOrThrow({ where: { id: previousId } }),
        prisma.post.findMany({ where: { organizationId } }),
      ]);
      const previousPost = posts.find((p) => p.group === previousGroup);
      const replacementPost = posts.find((p) => p.group === group);

      expect(replacement.internalId).toBe(stagedInternalId);
      expect(replacement.inBetweenSteps).toBe(true);
      expect(replacement.providerConfigId).toBeNull();
      expect(previous.internalId).toBe(previousInternalId);
      expect(previous.deletedAt).toBeNull();
      expect(previousPost?.integrationId).toBe(previousId);
      expect(previousPost?.deletedAt).toBeNull();
      expect(replacementPost?.integrationId).toBe(replacementId);
      expect(replacementPost?.deletedAt).toBeNull();
    } finally {
      await cleanup(prisma, organizationId);
    }
  });
});

// KAN-1905: the normal channel-delete route soft-deletes the integration, so the
// schema's `onDelete: Cascade` on AnalyticsAlertRule.integrationId never fires.
// Without an explicit delete, a channel-scoped rule survives its channel, the
// daily sweep keeps evaluating it against the retained snapshots, and the rule
// keeps firing for a channel the user removed.
describe('channel deletion vs channel-scoped alert rules (integration)', () => {
  const cleanupOrgs = async (prisma: PrismaClient, orgIds: string[]) => {
    await prisma.analyticsAlertRule.deleteMany({
      where: { organizationId: { in: orgIds } },
    });
    await prisma.integration.deleteMany({
      where: { organizationId: { in: orgIds } },
    });
    await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.$disconnect();
  };

  it('deletes the channel-scoped rule with the channel and leaves every other rule alone', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const orgIds: string[] = [];
    try {
      const org = await prisma.organization.create({ data: { name: 'KAN-1905 A' } });
      const otherOrg = await prisma.organization.create({ data: { name: 'KAN-1905 B' } });
      orgIds.push(org.id, otherOrg.id);

      const channel = await prisma.integration.create({
        data: {
          organizationId: org.id,
          internalId: 'kan-1905-channel',
          name: 'Channel to delete',
          providerIdentifier: 'facebook',
          type: 'social',
          token: 'token',
        },
      });
      const sibling = await prisma.integration.create({
        data: {
          organizationId: org.id,
          internalId: 'kan-1905-sibling',
          name: 'Sibling channel',
          providerIdentifier: 'facebook',
          type: 'social',
          token: 'token',
        },
      });
      const foreign = await prisma.integration.create({
        data: {
          organizationId: otherOrg.id,
          internalId: 'kan-1905-foreign',
          name: 'Foreign channel',
          providerIdentifier: 'facebook',
          type: 'social',
          token: 'token',
        },
      });

      const scopedRule = await prisma.analyticsAlertRule.create({
        data: {
          organizationId: org.id,
          integrationId: channel.id,
          metric: 'followers',
          comparator: 'gte',
          threshold: 1000,
        },
      });
      const siblingRule = await prisma.analyticsAlertRule.create({
        data: {
          organizationId: org.id,
          integrationId: sibling.id,
          metric: 'followers',
          comparator: 'gte',
          threshold: 1000,
        },
      });
      const orgWideRule = await prisma.analyticsAlertRule.create({
        data: {
          organizationId: org.id,
          integrationId: null,
          metric: 'followers',
          comparator: 'gte',
          threshold: 1000,
        },
      });
      const foreignRule = await prisma.analyticsAlertRule.create({
        data: {
          organizationId: otherOrg.id,
          integrationId: foreign.id,
          metric: 'followers',
          comparator: 'gte',
          threshold: 1000,
        },
      });

      await makeRepository(prisma).deleteChannel(org.id, channel.id);

      // The channel is soft-deleted (posts/history retained)…
      const deletedChannel = await prisma.integration.findUnique({
        where: { id: channel.id },
      });
      expect(deletedChannel?.deletedAt).not.toBeNull();
      // …and its scoped rule is gone, matching the schema's documented cascade.
      expect(
        await prisma.analyticsAlertRule.findUnique({ where: { id: scopedRule.id } })
      ).toBeNull();
      // No cross-channel, org-wide, or cross-org rule is affected.
      expect(
        await prisma.analyticsAlertRule.findUnique({ where: { id: siblingRule.id } })
      ).not.toBeNull();
      expect(
        await prisma.analyticsAlertRule.findUnique({ where: { id: orgWideRule.id } })
      ).not.toBeNull();
      expect(
        await prisma.analyticsAlertRule.findUnique({ where: { id: foreignRule.id } })
      ).not.toBeNull();
    } finally {
      await cleanupOrgs(prisma, orgIds);
    }
  });

  it('never returns a rule scoped to a soft-deleted channel to the sweep', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const orgIds: string[] = [];
    try {
      const org = await prisma.organization.create({ data: { name: 'KAN-1905 C' } });
      orgIds.push(org.id);

      const live = await prisma.integration.create({
        data: {
          organizationId: org.id,
          internalId: 'kan-1905-live',
          name: 'Live channel',
          providerIdentifier: 'facebook',
          type: 'social',
          token: 'token',
        },
      });
      const removed = await prisma.integration.create({
        data: {
          organizationId: org.id,
          internalId: 'kan-1905-removed',
          name: 'Removed channel',
          providerIdentifier: 'facebook',
          type: 'social',
          token: 'token',
          deletedAt: new Date(),
        },
      });

      const liveRule = await prisma.analyticsAlertRule.create({
        data: {
          organizationId: org.id,
          integrationId: live.id,
          metric: 'followers',
          comparator: 'gte',
          threshold: 10,
        },
      });
      // A pre-existing dangling rule (created before the delete route cleaned up)
      // must stop evaluating even though its retained snapshots still load.
      const danglingRule = await prisma.analyticsAlertRule.create({
        data: {
          organizationId: org.id,
          integrationId: removed.id,
          metric: 'followers',
          comparator: 'gte',
          threshold: 10,
        },
      });
      const anyChannelRule = await prisma.analyticsAlertRule.create({
        data: {
          organizationId: org.id,
          integrationId: null,
          metric: 'followers',
          comparator: 'gte',
          threshold: 10,
        },
      });

      const rules = await makeAnalyticsRepository(prisma).getEnabledAlertRules(org.id);
      const ids = rules.map((rule) => rule.id);

      expect(ids).toContain(liveRule.id);
      expect(ids).toContain(anyChannelRule.id);
      expect(ids).not.toContain(danglingRule.id);
    } finally {
      await cleanupOrgs(prisma, orgIds);
    }
  });

  it('backfills away rules left behind by channels deleted before the route fix', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const orgIds: string[] = [];
    try {
      const org = await prisma.organization.create({ data: { name: 'KAN-1905 D' } });
      orgIds.push(org.id);

      const live = await prisma.integration.create({
        data: {
          organizationId: org.id,
          internalId: 'kan-1905-backfill-live',
          name: 'Live channel',
          providerIdentifier: 'facebook',
          type: 'social',
          token: 'token',
        },
      });
      const removed = await prisma.integration.create({
        data: {
          organizationId: org.id,
          internalId: 'kan-1905-backfill-removed',
          name: 'Removed channel',
          providerIdentifier: 'facebook',
          type: 'social',
          token: 'token',
          deletedAt: new Date(),
        },
      });

      const liveRule = await prisma.analyticsAlertRule.create({
        data: {
          organizationId: org.id,
          integrationId: live.id,
          metric: 'followers',
          comparator: 'gte',
          threshold: 10,
        },
      });
      const orphanRule = await prisma.analyticsAlertRule.create({
        data: {
          organizationId: org.id,
          integrationId: removed.id,
          metric: 'followers',
          comparator: 'gte',
          threshold: 10,
        },
      });
      const anyChannelRule = await prisma.analyticsAlertRule.create({
        data: {
          organizationId: org.id,
          integrationId: null,
          metric: 'followers',
          comparator: 'gte',
          threshold: 10,
        },
      });

      const service = new BackfillService(
        prisma as unknown as PrismaService,
        {} as never
      );
      await (service as any).deleteAlertRulesForDeletedChannels(prisma);

      expect(
        await prisma.analyticsAlertRule.findUnique({ where: { id: orphanRule.id } })
      ).toBeNull();
      expect(
        await prisma.analyticsAlertRule.findUnique({ where: { id: liveRule.id } })
      ).not.toBeNull();
      expect(
        await prisma.analyticsAlertRule.findUnique({ where: { id: anyChannelRule.id } })
      ).not.toBeNull();
    } finally {
      await cleanupOrgs(prisma, orgIds);
    }
  });
});

describe('IntegrationRepository.createOrUpdateIntegration shared-token propagation (integration)', () => {
  it('updates same-org same-provider siblings without touching credentials in another organization', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = makeRepository(prisma);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const orgIds: string[] = [];
    const oldExpiry = new Date('2030-01-01T00:00:00.000Z');

    try {
      const orgA = await prisma.organization.create({
        data: { name: `KAN-2574 A ${suffix}` },
      });
      const orgB = await prisma.organization.create({
        data: { name: `KAN-2574 B ${suffix}` },
      });
      orgIds.push(orgA.id, orgB.id);

      const createRow = (
        organizationId: string,
        internalId: string,
        providerIdentifier: string,
        token: string,
        refreshToken: string
      ) =>
        prisma.integration.create({
          data: {
            organizationId,
            internalId,
            name: internalId,
            providerIdentifier,
            type: 'social',
            token: AuthService.fixedEncryption(token),
            refreshToken: AuthService.fixedEncryption(refreshToken),
            rootInternalId: 'linkedin-person',
            refreshNeeded: true,
            tokenExpiration: oldExpiry,
          },
        });

      const target = await createRow(
        orgA.id,
        `target-${suffix}`,
        'linkedin',
        'old-target-access',
        'old-target-refresh'
      );
      const sibling = await createRow(
        orgA.id,
        `sibling-${suffix}`,
        'linkedin',
        'old-sibling-access',
        'old-sibling-refresh'
      );
      const otherProvider = await createRow(
        orgA.id,
        `facebook-${suffix}`,
        'facebook',
        'old-facebook-access',
        'old-facebook-refresh'
      );
      const foreign = await createRow(
        orgB.id,
        `foreign-${suffix}`,
        'linkedin',
        'old-foreign-access',
        'old-foreign-refresh'
      );

      await repository.createOrUpdateIntegration(
        undefined,
        true,
        orgA.id,
        'LinkedIn target',
        undefined,
        'social',
        target.internalId,
        'linkedin',
        'new-access',
        'new-refresh',
        3600,
        'LinkedIn user'
      );

      const [targetAfter, siblingAfter, otherProviderAfter, foreignAfter] =
        await Promise.all(
          [target, sibling, otherProvider, foreign].map((row) =>
            prisma.integration.findUniqueOrThrow({ where: { id: row.id } })
          )
        );

      for (const row of [targetAfter, siblingAfter]) {
        expect(AuthService.fixedDecryption(row.token)).toBe('new-access');
        expect(AuthService.fixedDecryption(row.refreshToken!)).toBe('new-refresh');
        expect(row.refreshNeeded).toBe(false);
        expect(row.tokenExpiration?.getTime()).toBeGreaterThan(Date.now());
      }

      expect(AuthService.fixedDecryption(otherProviderAfter.token)).toBe(
        'old-facebook-access'
      );
      expect(
        AuthService.fixedDecryption(otherProviderAfter.refreshToken!)
      ).toBe('old-facebook-refresh');
      expect(otherProviderAfter.refreshNeeded).toBe(true);
      expect(otherProviderAfter.tokenExpiration?.getTime()).toBe(
        oldExpiry.getTime()
      );

      expect(AuthService.fixedDecryption(foreignAfter.token)).toBe(
        'old-foreign-access'
      );
      expect(AuthService.fixedDecryption(foreignAfter.refreshToken!)).toBe(
        'old-foreign-refresh'
      );
      expect(foreignAfter.refreshNeeded).toBe(true);
      expect(foreignAfter.tokenExpiration?.getTime()).toBe(oldExpiry.getTime());
    } finally {
      await prisma.integration.deleteMany({ where: { organizationId: { in: orgIds } } });
      await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
      await prisma.$disconnect();
    }
  });
});
