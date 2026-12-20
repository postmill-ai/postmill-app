import { describe, expect, inject, it } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import {
  PrismaRepository,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { PostsRepository } from './posts.repository';
import { encodePublicPostsCursor } from './public.posts.cursor';

const makeRepository = (prisma: ReturnType<typeof getTestPrisma>) =>
  new PostsRepository(
    new PrismaRepository<'post'>(prisma as unknown as PrismaService),
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any
  );

async function seedOrg(prisma: ReturnType<typeof getTestPrisma>, suffix: string) {
  const org = await prisma.organization.create({
    data: { name: `KAN-2597 ${suffix}` },
  });
  const integration = await prisma.integration.create({
    data: {
      organizationId: org.id,
      internalId: `internal-${suffix}`,
      name: `Channel ${suffix}`,
      providerIdentifier: 'instagram',
      type: 'channel',
      token: 'not-a-real-credential',
    },
  });
  return { org, integration };
}

describe('public posts pagination SQL (integration)', () => {
  it('orders same-timestamp recurring ties by code point and resumes without gaps or duplicates', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    try {
      const { org, integration } = await seedOrg(prisma, 'ties');
      await prisma.post.createMany({
        data: [
          {
            id: 'tie-a_b',
            organizationId: org.id,
            integrationId: integration.id,
            content: 'underscore',
            group: 'g1',
            publishDate: new Date('2026-05-01T09:00:00.000Z'),
            intervalInDays: 1,
          },
          {
            id: 'tie-a-b',
            organizationId: org.id,
            integrationId: integration.id,
            content: 'hyphen',
            group: 'g2',
            publishDate: new Date('2026-05-01T09:00:00.000Z'),
            intervalInDays: 1,
          },
          {
            id: 'tie-ordinary-a_b',
            organizationId: org.id,
            integrationId: integration.id,
            content: 'ordinary underscore',
            group: 'g3',
            publishDate: new Date('2026-06-02T09:00:00.000Z'),
          },
          {
            id: 'tie-ordinary-a-b',
            organizationId: org.id,
            integrationId: integration.id,
            content: 'ordinary hyphen',
            group: 'g4',
            publishDate: new Date('2026-06-02T09:00:00.000Z'),
          },
        ],
      });

      const repository = makeRepository(prisma);
      const seen: string[] = [];
      let nextCursor: string | undefined;

      for (let pages = 0; pages < 20; pages += 1) {
        const result = await repository.getPosts(
          org.id,
          {
            startDate: '2026-06-01T00:00:00.000Z',
            endDate: '2026-06-03T23:59:59.999Z',
            limit: 1,
            ...(nextCursor ? { nextCursor } : {}),
          } as any,
          undefined,
          { complete: true }
        );
        const page = result.slice(0, 1);
        seen.push(
          ...page.map(
            (post: any) => `${post.id}@${post.publishDate.toISOString()}`
          )
        );
        if (result.length <= 1) break;
        nextCursor = encodePublicPostsCursor(page[page.length - 1]);
      }

      expect(seen).toEqual([
        'tie-a-b@2026-06-01T09:00:00.000Z',
        'tie-a_b@2026-06-01T09:00:00.000Z',
        'tie-a-b@2026-06-02T09:00:00.000Z',
        'tie-a_b@2026-06-02T09:00:00.000Z',
        'tie-ordinary-a-b@2026-06-02T09:00:00.000Z',
        'tie-ordinary-a_b@2026-06-02T09:00:00.000Z',
        'tie-a-b@2026-06-03T09:00:00.000Z',
        'tie-a_b@2026-06-03T09:00:00.000Z',
      ]);
    } finally {
      await prisma.$disconnect();
    }
  });

  it('filters old recurring series by their next occurrence and excludes channel-less drafts', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    try {
      const { org, integration } = await seedOrg(prisma, 'recurring');
      await prisma.post.createMany({
        data: [
          {
            id: 'live-recurring',
            organizationId: org.id,
            integrationId: integration.id,
            content: 'weekly in window',
            group: 'g1',
            publishDate: new Date('2026-01-01T09:00:00.000Z'),
            intervalInDays: 7,
          },
          {
            id: 'old-circular-outside-window',
            organizationId: org.id,
            integrationId: integration.id,
            content: 'next occurrence after window',
            group: 'g2',
            publishDate: new Date('2026-01-01T09:00:00.000Z'),
            intervalInDays: 400,
          },
          {
            id: 'channel-less-draft',
            organizationId: org.id,
            integrationId: null,
            content: 'no channel',
            group: 'g3',
            publishDate: new Date('2026-06-02T09:00:00.000Z'),
            state: 'DRAFT',
          },
        ],
      });

      const repository = makeRepository(prisma);
      const candidates = await (repository as any)._queryPublicPostCandidates(
        org.id,
        new Date('2026-06-01T00:00:00.000Z'),
        new Date('2026-06-30T23:59:59.999Z'),
        null,
        null,
        101
      );

      expect(candidates.map((row: any) => row.id)).toEqual([
        'live-recurring',
      ]);
      expect(new Date(candidates[0].firstOccurrence).toISOString()).toBe(
        '2026-06-04T09:00:00.000Z'
      );
    } finally {
      await prisma.$disconnect();
    }
  });
});
