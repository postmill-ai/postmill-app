import { randomUUID } from 'node:crypto';
import { inject } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { FileRepository } from './file.repository';
import { FileUsageRepository } from './file-usage.repository';

const makeRepositories = (prisma: ReturnType<typeof getTestPrisma>) => {
  const service = prisma as unknown as PrismaService;
  return {
    files: new FileRepository(
      new PrismaRepository<'file'>(service),
      new PrismaRepository<'fileFolder'>(service),
      new PrismaTransaction(service),
    ),
    usage: new FileUsageRepository(
      new PrismaRepository<'file'>(service),
      new PrismaRepository<'fileUsageEvent'>(service),
      new PrismaTransaction(service),
    ),
  };
};

describe('FileUsageRepository (integration)', () => {
  it('isolates tenants and makes concurrent retries idempotent without tracking hidden files', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const { usage } = makeRepositories(prisma);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const orgOne = `usage-org-one-${suffix}`;
    const orgTwo = `usage-org-two-${suffix}`;
    const file = `usage-file-${suffix}`;
    const otherOrgFile = `usage-other-org-${suffix}`;
    const internal = `usage-internal-${suffix}`;
    const trashed = `usage-trashed-${suffix}`;

    try {
      await prisma.organization.createMany({
        data: [{ id: orgOne, name: 'Usage one' }, { id: orgTwo, name: 'Usage two' }],
      });
      await prisma.file.createMany({
        data: [
          { id: file, organizationId: orgOne, name: 'logo.png', path: '/uploads/logo.png' },
          { id: otherOrgFile, organizationId: orgTwo, name: 'other.png', path: '/uploads/other.png' },
          {
            id: internal, organizationId: orgOne, name: 'mask.png', path: '/uploads/mask.png',
            metadata: { internal: 'design-asset' },
          },
          {
            id: trashed, organizationId: orgOne, name: 'trash.png', path: '/uploads/trash.png',
            deletedAt: new Date(),
          },
        ],
      });

      const actionId = randomUUID();
      expect(await usage.record(orgOne, file, 'insert', actionId)).toBe('recorded');
      expect(await usage.record(orgOne, file, 'insert', actionId)).toBe('replayed');
      expect(await usage.record(orgOne, otherOrgFile, 'insert', randomUUID())).toBe('missing');
      expect(await usage.record(orgOne, file, 'replace', actionId)).toBe('conflict');
      expect(await usage.record(orgOne, internal, 'insert', randomUUID())).toBe('missing');
      expect(await usage.record(orgOne, trashed, 'insert', randomUUID())).toBe('missing');
      expect(await usage.record(orgTwo, otherOrgFile, 'insert', actionId)).toBe('recorded');

      const retryId = randomUUID();
      const retries = await Promise.all([
        usage.record(orgOne, file, 'replace', retryId),
        usage.record(orgOne, file, 'replace', retryId),
      ]);
      expect(retries.sort()).toEqual(['recorded', 'replayed']);

      const stored = await prisma.file.findUniqueOrThrow({ where: { id: file } });
      const events = await prisma.fileUsageEvent.findMany({
        where: { organizationId: orgOne, fileId: file },
        orderBy: { usedAt: 'desc' },
      });
      expect(stored.usageCount).toBe(2);
      expect(stored.lastUsedAt).toEqual(events[0].usedAt);
      expect(events).toHaveLength(2);
      expect(await prisma.fileUsageEvent.count({ where: { organizationId: orgTwo } })).toBe(1);
      expect(await prisma.fileUsageEvent.count({ where: { fileId: { in: [internal, trashed] } } })).toBe(0);
    } finally {
      await prisma.organization.deleteMany({ where: { id: { in: [orgOne, orgTwo] } } });
      await prisma.$disconnect();
    }
  });

  it('returns stable filtered usage pages with unused files last and no cross-tenant rows', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const { files } = makeRepositories(prisma);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const org = `usage-sort-org-${suffix}`;
    const otherOrg = `usage-sort-other-${suffix}`;
    const folder = `usage-sort-folder-${suffix}`;
    const ids = ['a', 'b', 'c', 'd'].map((id) => `usage-sort-${id}-${suffix}`);
    const [a, b, c, d] = ids;
    const document = `usage-sort-document-${suffix}`;
    const internal = `usage-sort-internal-${suffix}`;
    const otherFile = `usage-sort-other-file-${suffix}`;
    const createdAt = new Date('2026-01-01T00:00:00.000Z');
    const tiedUse = new Date('2026-02-01T00:00:00.000Z');

    try {
      await prisma.organization.createMany({
        data: [{ id: org, name: 'Usage sort' }, { id: otherOrg, name: 'Usage other' }],
      });
      await prisma.fileFolder.create({ data: { id: folder, organizationId: org, name: 'Logos' } });
      await prisma.file.createMany({
        data: [
          ...ids.map((id, index) => ({
            id, organizationId: org, folderId: folder, name: `${id}.png`, originalName: 'Shared logo',
            path: `/uploads/${id}.png`, type: 'image', createdAt,
            usageCount: index < 2 ? 2 : index === 2 ? 1 : 0,
            lastUsedAt: index < 2 ? tiedUse : index === 2 ? new Date('2026-01-15T00:00:00.000Z') : null,
          })),
          {
            id: document, organizationId: org, folderId: folder, name: 'shared.pdf', originalName: 'Shared logo',
            path: '/uploads/shared.pdf', type: 'document', usageCount: 99, lastUsedAt: new Date('2026-03-01T00:00:00.000Z'),
          },
          {
            id: internal, organizationId: org, folderId: folder, name: 'shared-mask.png', originalName: 'Shared logo',
            path: '/uploads/shared-mask.png', type: 'image', usageCount: 100,
            lastUsedAt: new Date('2026-04-01T00:00:00.000Z'), metadata: { internal: 'design-asset' },
          },
          {
            id: otherFile, organizationId: otherOrg, name: 'other.png', originalName: 'Shared logo',
            path: '/uploads/other.png', type: 'image', usageCount: 1, lastUsedAt: tiedUse,
          },
        ],
      });

      const tied = [a, b].sort((left, right) => right.localeCompare(left));
      for (const sort of ['lastUsedAt', 'usageCount']) {
        const pages = [];
        for (let page = 1; page <= 4; page += 1) {
          const result = await files.getFiles(
            org, page, 'Shared', folder, 'image', undefined, sort, 'desc', 1
          );
          expect(result.pages).toBe(4);
          pages.push(...result.results.map((item) => item.id));
        }
        expect(pages).toEqual([...tied, c, d]);
      }

      const other = await files.getFiles(
        otherOrg, 1, 'Shared', undefined, 'image', undefined, 'usageCount', 'desc', 1
      );
      expect(other.results.map((item) => item.id)).toEqual([otherFile]);
      expect(other.pages).toBe(1);
    } finally {
      await prisma.organization.deleteMany({ where: { id: { in: [org, otherOrg] } } });
      await prisma.$disconnect();
    }
  });
});
