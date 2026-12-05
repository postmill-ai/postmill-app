import { inject } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import {
  PrismaRepository,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { BrandsRepository } from './brands.repository';

describe('BrandsRepository hashtag sets (integration)', () => {
  it('scopes CRUD by org and brand and cascades brand deletion', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new BrandsRepository(
      new PrismaRepository<'aIBrandProfile'>(prisma as unknown as PrismaService),
      new PrismaRepository<'brandHashtagSet'>(prisma as unknown as PrismaService)
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `hashtag-org-${suffix}`;
    const otherOrganizationId = `hashtag-other-org-${suffix}`;
    const brandId = `hashtag-brand-${suffix}`;

    try {
      await prisma.organization.createMany({
        data: [
          { id: organizationId, name: 'Hashtag test org' },
          { id: otherOrganizationId, name: 'Other hashtag test org' },
        ],
      });
      await prisma.aIBrandProfile.create({
        data: { id: brandId, organizationId, name: 'Brand' },
      });

      const created = await repository.createHashtagSet(organizationId, brandId, {
        name: 'Launch',
        hashtags: ['one', 'two'],
      });
      expect(await repository.listHashtagSets(organizationId, brandId)).toEqual([
        expect.objectContaining({ id: created.id, hashtags: ['one', 'two'] }),
      ]);
      expect(await repository.listHashtagSets(otherOrganizationId, brandId)).toEqual([]);
      expect(
        await repository.updateHashtagSet(otherOrganizationId, brandId, created.id, {
          name: 'Foreign',
          hashtags: ['bad'],
        })
      ).toBeNull();

      await repository.updateHashtagSet(organizationId, brandId, created.id, {
        name: 'Updated',
        hashtags: ['three'],
      });
      expect(await repository.listHashtagSets(organizationId, brandId)).toEqual([
        expect.objectContaining({ name: 'Updated', hashtags: ['three'] }),
      ]);

      await prisma.aIBrandProfile.delete({ where: { id: brandId } });
      expect(await prisma.brandHashtagSet.count({ where: { id: created.id } })).toBe(0);
    } finally {
      await prisma.organization.deleteMany({
        where: { id: { in: [organizationId, otherOrganizationId] } },
      });
      await prisma.$disconnect();
    }
  });
});
