import { Prisma } from '@prisma/client';
import { describe, expect, inject, it } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { DataExportService } from './data-export.service';

describe('DataExportService file visibility (integration)', () => {
  it('includes SQL-null and unmarked metadata while excluding internal files', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const service = new DataExportService(prisma as unknown as PrismaService, {
      create: async () => ({}),
    } as any);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const userId = `data-export-user-${suffix}`;
    const orgId = `data-export-org-${suffix}`;
    const ids = {
      nullMetadata: `data-export-null-${suffix}`,
      noInternal: `data-export-unmarked-${suffix}`,
      preview: `data-export-preview-${suffix}`,
      submission: `data-export-submission-${suffix}`,
    };

    try {
      await prisma.user.create({
        data: { id: userId, email: `${userId}@example.com`, providerName: 'LOCAL' },
      });
      await prisma.organization.create({ data: { id: orgId, name: 'Data export' } });
      await prisma.file.createMany({
        data: [
          {
            id: ids.nullMetadata,
            organizationId: orgId,
            name: 'null-metadata.png',
            path: '/uploads/null-metadata.png',
            metadata: Prisma.DbNull,
          },
          {
            id: ids.noInternal,
            organizationId: orgId,
            name: 'unmarked.png',
            path: '/uploads/unmarked.png',
            metadata: { source: 'upload' },
          },
          {
            id: ids.preview,
            organizationId: orgId,
            name: 'preview.png',
            path: '/uploads/preview.png',
            metadata: { internal: 'design-preview' },
          },
          {
            id: ids.submission,
            organizationId: orgId,
            name: 'submission.mp4',
            path: '/uploads/submission.mp4',
            metadata: { internal: 'design-submission' },
          },
        ],
      });

      const result = await service.exportUserData(userId, orgId);
      const organizationData = result.organizationData as { files: Array<{ id: string }> };
      const exportedIds = organizationData.files.map((file) => file.id);

      expect(exportedIds).toHaveLength(2);
      expect(exportedIds).toEqual(expect.arrayContaining([ids.nullMetadata, ids.noInternal]));
      expect(exportedIds).not.toContain(ids.preview);
      expect(exportedIds).not.toContain(ids.submission);
    } finally {
      await prisma.organization.deleteMany({ where: { id: orgId } });
      await prisma.user.deleteMany({ where: { id: userId } });
      await prisma.$disconnect();
    }
  });
});
