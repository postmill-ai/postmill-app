import { inject } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { BrandsRepository } from './brands.repository';
import { BrandsService } from '@postmill-ai/nestjs-libraries/brands/brands.service';
import { MAX_HASHTAG_SETS_PER_BRAND } from '@postmill-ai/helpers/utils/hashtags';

describe('BrandsRepository hashtag sets (integration)', () => {
  it('scopes CRUD by org and brand and cascades brand deletion', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new BrandsRepository(
      new PrismaRepository<'aIBrandProfile'>(prisma as unknown as PrismaService),
      new PrismaRepository<'brandHashtagSet'>(prisma as unknown as PrismaService),
      new PrismaTransaction(prisma as unknown as PrismaService)
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `hashtag-org-${suffix}`;
    const otherOrganizationId = `hashtag-other-org-${suffix}`;
    const brandId = `hashtag-brand-${suffix}`;
    const secondBrandId = `hashtag-second-brand-${suffix}`;

    try {
      await prisma.organization.createMany({
        data: [
          { id: organizationId, name: 'Hashtag test org' },
          { id: otherOrganizationId, name: 'Other hashtag test org' },
        ],
      });
      await prisma.aIBrandProfile.createMany({
        data: [
          { id: brandId, organizationId, name: 'Brand' },
          { id: secondBrandId, organizationId, name: 'Second brand' },
        ],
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

      await expect(
        repository.createHashtagSet(organizationId, brandId, {
          name: 'Updated',
          hashtags: ['duplicate'],
        })
      ).rejects.toMatchObject({ code: 'P2002' });
      await expect(
        repository.createHashtagSet(organizationId, secondBrandId, {
          name: 'Updated',
          hashtags: ['allowed'],
        })
      ).resolves.toMatchObject({ brandProfileId: secondBrandId });

      const race = await Promise.allSettled([
        repository.createHashtagSet(organizationId, brandId, {
          name: 'Race',
          hashtags: ['one'],
        }),
        repository.createHashtagSet(organizationId, brandId, {
          name: 'Race',
          hashtags: ['two'],
        }),
      ]);
      expect(race.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(race.filter((result) => result.status === 'rejected')).toHaveLength(1);

      const count = await repository.countHashtagSets(organizationId, brandId);
      await prisma.brandHashtagSet.createMany({
        data: Array.from(
          { length: MAX_HASHTAG_SETS_PER_BRAND - count },
          (_, index) => ({
            organizationId,
            brandProfileId: brandId,
            name: `Set ${index}`,
            hashtags: ['one'],
          })
        ),
      });
      await expect(
        new BrandsService(repository).createHashtagSet(organizationId, brandId, {
          name: 'Over the cap',
          hashtags: ['one'],
        })
      ).rejects.toMatchObject({ status: 400 });

      await prisma.aIBrandProfile.delete({ where: { id: brandId } });
      expect(await prisma.brandHashtagSet.count({ where: { brandProfileId: brandId } })).toBe(0);
    } finally {
      await prisma.organization.deleteMany({
        where: { id: { in: [organizationId, otherOrganizationId] } },
      });
      await prisma.$disconnect();
    }
  });
});
