import 'reflect-metadata';
import { inject } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  PrismaRepository,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { EncryptionService } from '@postmill-ai/nestjs-libraries/encryption/encryption.service';

const {
  mockRedisSet,
  mockRedisGet,
  mockRedisDel,
  mockAcquireLock,
  mockReleaseLock,
} = vi.hoisted(() => ({
  mockRedisSet: vi.fn(),
  mockRedisGet: vi.fn(),
  mockRedisDel: vi.fn(),
  mockAcquireLock: vi.fn(),
  mockReleaseLock: vi.fn(),
}));

vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: { set: mockRedisSet, get: mockRedisGet, del: mockRedisDel },
}));

vi.mock('@postmill-ai/nestjs-libraries/redis/redis-lock', () => ({
  acquireLockWithOwner: mockAcquireLock,
  releaseLock: mockReleaseLock,
}));

import { SocialCommentsRepository } from './social.comments.repository';
import { SocialCommentsService } from './social.comments.service';

describe('SocialCommentsService queued replies across shared bot configs (integration)', () => {
  it('stores a reply for config B when the drain starts from config A sharing its bot token', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const previousJwtSecret = process.env.JWT_SECRET;
    const previousEncryptionKey = process.env.ENCRYPTION_KEY;
    const previousTelegramToken = process.env.TELEGRAM_TOKEN;
    process.env.JWT_SECRET = 'integration-test-jwt-secret';
    delete process.env.ENCRYPTION_KEY;
    delete process.env.TELEGRAM_TOKEN;
    mockRedisSet.mockResolvedValue('OK');
    mockRedisGet.mockResolvedValue(null);
    mockRedisDel.mockResolvedValue(1);
    mockAcquireLock.mockResolvedValue('lease-owner');
    mockReleaseLock.mockResolvedValue(undefined);

    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const orgAId = randomUUID();
    const orgBId = randomUUID();
    const configAId = randomUUID();
    const configBId = randomUUID();
    const integrationAId = randomUUID();
    const integrationBId = randomUUID();
    const postAId = randomUUID();
    const postBId = randomUUID();
    const botToken = `shared-bot-${suffix}`;
    const chatA = `-100100${suffix.replace(/\D/g, '').slice(-4) || '1'}`;
    const chatB = `-100200${suffix.replace(/\D/g, '').slice(-4) || '2'}`;
    const encryption = new EncryptionService();

    try {
      await prisma.organization.createMany({
        data: [
          { id: orgAId, name: `Telegram shared bot org A ${suffix}` },
          { id: orgBId, name: `Telegram shared bot org B ${suffix}` },
        ],
      });
      // Two different config rows hold the same bot token (different random IVs
      // encrypting the same plaintext), so config A's drain must still resolve
      // posts connected through config B.
      await prisma.orgProviderConfiguration.createMany({
        data: [
          {
            id: configAId,
            organizationId: orgAId,
            identifier: 'telegram',
            name: `Bot A ${suffix}`,
            enabled: true,
            version: 'v1',
            clientId: encryption.encrypt(botToken),
          },
          {
            id: configBId,
            organizationId: orgBId,
            identifier: 'telegram',
            name: `Bot B ${suffix}`,
            enabled: true,
            version: 'v1',
            clientId: encryption.encrypt(botToken),
          },
        ],
      });
      await prisma.integration.createMany({
        data: [
          {
            id: integrationAId,
            organizationId: orgAId,
            internalId: `tg-${suffix}-a`,
            name: 'Telegram channel A',
            providerIdentifier: 'telegram',
            type: 'social',
            token: encryption.encrypt(chatA),
            providerConfigId: configAId,
          },
          {
            id: integrationBId,
            organizationId: orgBId,
            internalId: `tg-${suffix}-b`,
            name: 'Telegram channel B',
            providerIdentifier: 'telegram',
            type: 'social',
            token: encryption.encrypt(chatB),
            providerConfigId: configBId,
          },
        ],
      });
      const integrationA = await prisma.integration.findUniqueOrThrow({
        where: { id: integrationAId },
      });
      const integrationB = await prisma.integration.findUniqueOrThrow({
        where: { id: integrationBId },
      });
      await prisma.post.createMany({
        data: [
          {
            id: postAId,
            organizationId: orgAId,
            integrationId: integrationAId,
            group: `group-${suffix}-a`,
            content: 'Post A',
            publishDate: new Date(),
            releaseId: '42',
          },
          {
            id: postBId,
            organizationId: orgBId,
            integrationId: integrationBId,
            group: `group-${suffix}-b`,
            content: 'Post B',
            publishDate: new Date(),
            releaseId: '43',
          },
        ],
      });
      const postA = await prisma.post.findUniqueOrThrow({
        where: { id: postAId },
        include: { integration: true },
      });

      const repository = new SocialCommentsRepository(
        new PrismaRepository<'socialComment'>(prisma as unknown as PrismaService),
        new PrismaRepository<'postCommentRead'>(prisma as unknown as PrismaService),
        new PrismaRepository<'userOrganization'>(prisma as unknown as PrismaService),
        new PrismaRepository<'post'>(prisma as unknown as PrismaService),
        new PrismaRepository<'inboxSavedReply'>(prisma as unknown as PrismaService),
        new PrismaRepository<'integration'>(prisma as unknown as PrismaService),
      );
      const provider = {
        commentsCapabilities: {
          read: true,
          reply: true,
          like: false,
          reconcileDeletions: false,
        },
        fetchCommentUpdates: vi.fn().mockResolvedValue({
          updates: [
            {
              chatPlatformId: chatB,
              postPlatformId: '43',
              comment: {
                platformCommentId: 'reply-for-b',
                author: { id: 'viewer-b', name: 'Viewer B' },
                content: 'Reply on config B post',
                createdAt: new Date().toISOString(),
              },
            },
          ],
          nextCursor: '77',
        }),
      };
      const integrationManager = {
        getSocialIntegrationUnchecked: vi.fn().mockReturnValue(provider),
        requireClientInformation: vi.fn().mockResolvedValue({
          client_id: botToken,
        }),
      };
      const postsService = {
        updateCommentCount: vi.fn().mockResolvedValue(undefined),
      };
      const webhooks = {
        dispatchEvent: vi.fn().mockResolvedValue(undefined),
      };
      const service = new SocialCommentsService(
        repository,
        postsService as any,
        integrationManager as any,
        { refresh: vi.fn() } as any,
        {} as any,
        webhooks as any,
        {} as any,
        { checkOutput: vi.fn() } as any,
        { getBrand: vi.fn() } as any,
      );

      // The drain starts from the post bound to config A, but the shared bot's
      // queue contains a reply targeting config B's channel/post.
      await service.syncComments(orgAId, {
        ...postA,
        integration: { ...integrationA, token: chatA },
      } as any);

      const stored = await prisma.socialComment.findUnique({
        where: {
          integrationId_platformCommentId: {
            integrationId: integrationBId,
            platformCommentId: 'reply-for-b',
          },
        },
      });
      expect(stored).toMatchObject({
        organizationId: orgBId,
        postId: postBId,
        integrationId: integrationBId,
        content: 'Reply on config B post',
      });
      expect(
        await prisma.socialComment.count({
          where: { integrationId: integrationAId },
        }),
      ).toBe(0);
      expect(webhooks.dispatchEvent).toHaveBeenCalledWith(
        orgBId,
        'comment.new',
        expect.objectContaining({
          postId: postBId,
          commentId: 'reply-for-b',
          integrationId: integrationBId,
        }),
      );
      expect(mockRedisSet).toHaveBeenCalledWith(
        expect.stringContaining('comments:update-cursor:telegram:'),
        '77',
        'EX',
        expect.any(Number),
      );
    } finally {
      await prisma.socialComment
        .deleteMany({ where: { organizationId: { in: [orgAId, orgBId] } } })
        .catch(() => undefined);
      await prisma.post
        .deleteMany({ where: { organizationId: { in: [orgAId, orgBId] } } })
        .catch(() => undefined);
      await prisma.integration
        .deleteMany({ where: { organizationId: { in: [orgAId, orgBId] } } })
        .catch(() => undefined);
      await prisma.orgProviderConfiguration
        .deleteMany({ where: { organizationId: { in: [orgAId, orgBId] } } })
        .catch(() => undefined);
      await prisma.organization
        .deleteMany({ where: { id: { in: [orgAId, orgBId] } } })
        .catch(() => undefined);
      await prisma.$disconnect();
      if (previousJwtSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = previousJwtSecret;
      if (previousEncryptionKey === undefined)
        delete process.env.ENCRYPTION_KEY;
      else process.env.ENCRYPTION_KEY = previousEncryptionKey;
      if (previousTelegramToken === undefined) delete process.env.TELEGRAM_TOKEN;
      else process.env.TELEGRAM_TOKEN = previousTelegramToken;
    }
  });
});
