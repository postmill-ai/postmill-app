import { inject } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { PostsRepository } from './posts.repository';

const makeRepository = (prisma: ReturnType<typeof getTestPrisma>) =>
  new PostsRepository(
    { model: prisma } as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    { model: prisma } as any
  );

const seedGroup = async (prisma: ReturnType<typeof getTestPrisma>) => {
  const organization = await prisma.organization.create({
    data: { name: 'KAN-88 group date test' },
  });
  const otherOrganization = await prisma.organization.create({
    data: { name: 'KAN-88 other org' },
  });
  const integrations = await Promise.all(
    ['instagram', 'facebook', 'tiktok'].map((providerIdentifier, index) =>
      prisma.integration.create({
        data: {
          internalId: `channel-${index}`,
          organizationId: organization.id,
          name: providerIdentifier,
          providerIdentifier,
          type: 'social',
          token: 'not-a-real-credential',
        },
      })
    )
  );
  const originalDate = new Date('2030-01-01T10:00:00.000Z');
  const roots = await Promise.all(
    integrations.map((integration, index) =>
      prisma.post.create({
        data: {
          state: index === 2 ? 'DRAFT' : 'QUEUE',
          publishDate: originalDate,
          organizationId: organization.id,
          integrationId: integration.id,
          content: 'Weekend cookie drop',
          group: 'group-kan88',
          releaseId: 'old-release',
          releaseURL: 'https://example.test/release',
          pausedAt: originalDate,
        },
      })
    )
  );
  const child = await prisma.post.create({
    data: {
      state: 'QUEUE',
      publishDate: new Date('2030-01-01T10:05:00.000Z'),
      organizationId: organization.id,
      integrationId: integrations[0].id,
      content: 'Thread child',
      group: 'group-kan88',
      parentPostId: roots[0].id,
    },
  });
  return { organization, otherOrganization, integrations, roots, child, originalDate };
};

describe('PostsRepository group dates (integration)', () => {
  it('moves three channel roots together and leaves thread children unchanged', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    try {
      const { organization, otherOrganization, roots, child } = await seedGroup(prisma);
      const repository = makeRepository(prisma);
      const groupRoots = await repository.getPostRootsByGroup(
        organization.id,
        'group-kan88'
      );

      expect(groupRoots.map((post) => post.id).sort()).toEqual(
        roots.map((post) => post.id).sort()
      );
      expect(groupRoots.map((post) => post.id)).not.toContain(child.id);
      expect(
        await repository.getPostRootsByGroup(otherOrganization.id, 'group-kan88')
      ).toEqual([]);

      const target = '2030-01-02T11:30:00.000Z';
      const updated = await repository.changeGroupDate(
        organization.id,
        groupRoots,
        target,
        'schedule'
      );
      expect(updated).toHaveLength(3);

      const persistedRoots = await prisma.post.findMany({
        where: { id: { in: roots.map((post) => post.id) } },
        orderBy: { id: 'asc' },
      });
      expect(persistedRoots.map((post) => post.publishDate.toISOString())).toEqual(
        roots.map(() => target)
      );
      expect(persistedRoots.map((post) => post.state).sort()).toEqual([
        'DRAFT',
        'QUEUE',
        'QUEUE',
      ].sort());
      expect(persistedRoots.every((post) => post.releaseId === null)).toBe(true);
      expect(persistedRoots.every((post) => post.releaseURL === null)).toBe(true);
      expect(persistedRoots.every((post) => post.pausedAt === null)).toBe(true);

      const persistedChild = await prisma.post.findUniqueOrThrow({
        where: { id: child.id },
      });
      expect(persistedChild.publishDate.toISOString()).toBe(
        '2030-01-01T10:05:00.000Z'
      );

      await prisma.organization.deleteMany({
        where: { id: { in: [organization.id, otherOrganization.id] } },
      });
    } finally {
      await prisma.$disconnect();
    }
  });

  it('rolls back an earlier root update when a later update fails', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    try {
      const { organization, otherOrganization, roots, originalDate } =
        await seedGroup(prisma);
      const repository = makeRepository(prisma);

      await expect(
        repository.changeGroupDate(
          organization.id,
          [
            { id: roots[0].id, state: 'QUEUE' },
            { id: 'missing-root', state: 'QUEUE' },
          ],
          '2030-01-02T11:30:00.000Z',
          'schedule'
        )
      ).rejects.toThrow();

      const persisted = await prisma.post.findUniqueOrThrow({
        where: { id: roots[0].id },
      });
      expect(persisted.publishDate).toEqual(originalDate);
      expect(persisted.releaseId).toBe('old-release');
      expect(persisted.releaseURL).toBe('https://example.test/release');

      await prisma.organization.deleteMany({
        where: { id: { in: [organization.id, otherOrganization.id] } },
      });
    } finally {
      await prisma.$disconnect();
    }
  });
});
