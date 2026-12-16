import { inject } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { BrandsRepository } from './brands.repository';

const font = (fileId: string, family: string, weights = [400]) => ({
  family,
  fileId,
  path: `/uploads/${fileId}.ttf`,
  weights,
});

describe('BrandsRepository custom-font concurrency (integration)', () => {
  it('keeps every font and creates one default profile when concurrent first uploads race', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new BrandsRepository(
      new PrismaRepository<'aIBrandProfile'>(
        prisma as unknown as PrismaService,
      ),
      new PrismaRepository<'brandHashtagSet'>(
        prisma as unknown as PrismaService,
      ),
      new PrismaTransaction(prisma as unknown as PrismaService),
    );
    const organization = await prisma.organization.create({
      data: { name: 'Font concurrency first-upload' },
    });
    const firstUploads = Array.from({ length: 12 }, (_, index) =>
      font(`font-${index}`, `Concurrent Sans ${index}`),
    );

    try {
      await Promise.all(
        firstUploads.map((entry) =>
          repository.addCustomFont(organization.id, entry),
        ),
      );

      const brands = await prisma.aIBrandProfile.findMany({
        where: { organizationId: organization.id },
      });
      expect(brands).toHaveLength(1);
      expect(brands[0].isDefault).toBe(true);
      const stored = brands[0].customFonts as Array<{ fileId: string }>;
      expect(stored).toHaveLength(firstUploads.length);
      expect(stored.map((entry) => entry.fileId).sort()).toEqual(
        firstUploads.map((entry) => entry.fileId).sort(),
      );
    } finally {
      await prisma.organization.delete({ where: { id: organization.id } });
      await prisma.$disconnect();
    }
  });

  it('preserves a concurrent add when another request removes a different font', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new BrandsRepository(
      new PrismaRepository<'aIBrandProfile'>(
        prisma as unknown as PrismaService,
      ),
      new PrismaRepository<'brandHashtagSet'>(
        prisma as unknown as PrismaService,
      ),
      new PrismaTransaction(prisma as unknown as PrismaService),
    );
    const organization = await prisma.organization.create({
      data: { name: 'Font concurrency add-remove' },
    });
    const removed = font('font-remove', 'Removed Sans');
    const kept = font('font-keep', 'Kept Sans');
    const added = font('font-add', 'Added Sans');
    await prisma.aIBrandProfile.create({
      data: {
        organizationId: organization.id,
        name: 'Default Brand',
        isDefault: true,
        customFonts: [removed, kept],
      },
    });

    try {
      await Promise.all([
        repository.removeCustomFont(organization.id, removed.fileId),
        repository.addCustomFont(organization.id, added),
      ]);

      const brand = await prisma.aIBrandProfile.findFirstOrThrow({
        where: { organizationId: organization.id },
      });
      expect(
        (brand.customFonts as Array<{ fileId: string }>).map(
          (entry) => entry.fileId,
        ),
      ).toEqual(expect.arrayContaining([kept.fileId, added.fileId]));
      expect(
        (brand.customFonts as Array<{ fileId: string }>).map(
          (entry) => entry.fileId,
        ),
      ).not.toContain(removed.fileId);
    } finally {
      await prisma.organization.delete({ where: { id: organization.id } });
      await prisma.$disconnect();
    }
  });

  it('keeps a single record when concurrent uploads replace the same font identity', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new BrandsRepository(
      new PrismaRepository<'aIBrandProfile'>(
        prisma as unknown as PrismaService,
      ),
      new PrismaRepository<'brandHashtagSet'>(
        prisma as unknown as PrismaService,
      ),
      new PrismaTransaction(prisma as unknown as PrismaService),
    );
    const organization = await prisma.organization.create({
      data: { name: 'Font concurrency replacement' },
    });
    const brand = await prisma.aIBrandProfile.create({
      data: {
        organizationId: organization.id,
        name: 'Default Brand',
        isDefault: true,
        customFonts: [],
      },
    });
    const replacementA = font('font-replacement-a', 'Replacement Sans', [700]);
    const replacementB = font('font-replacement-b', 'Replacement Sans', [700]);

    try {
      await Promise.all([
        repository.addCustomFont(organization.id, replacementA, brand.id),
        repository.addCustomFont(organization.id, replacementB, brand.id),
      ]);

      const stored = await prisma.aIBrandProfile.findUniqueOrThrow({
        where: { id: brand.id },
      });
      const fonts = stored.customFonts as Array<{ fileId: string }>;
      expect(fonts).toHaveLength(1);
      expect([replacementA.fileId, replacementB.fileId]).toContain(fonts[0].fileId);
    } finally {
      await prisma.organization.delete({ where: { id: organization.id } });
      await prisma.$disconnect();
    }
  });
});
