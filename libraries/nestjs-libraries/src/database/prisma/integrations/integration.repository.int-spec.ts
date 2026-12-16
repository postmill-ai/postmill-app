import { inject } from 'vitest';
import { PrismaClient } from '@prisma/client';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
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
