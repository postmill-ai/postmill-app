import { inject } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { PrismaRepository, PrismaService, PrismaTransaction } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { BrandsRepository } from './brands.repository';

describe('BrandsRepository hashtag-set capacity (integration)', () => {
  it('allows only one concurrent insertion at the 100-set cap', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new BrandsRepository(
      new PrismaRepository<'aIBrandProfile'>(prisma as unknown as PrismaService),
      new PrismaRepository<'brandHashtagSet'>(prisma as unknown as PrismaService),
      new PrismaTransaction(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `hashtag-cap-org-${suffix}`;
    const brandProfileId = `hashtag-cap-brand-${suffix}`;
    try {
      await prisma.organization.create({ data: { id: organizationId, name: 'Hashtag cap test org' } });
      await prisma.aIBrandProfile.create({ data: { id: brandProfileId, organizationId, name: 'Brand' } });
      await prisma.brandHashtagSet.createMany({
        data: Array.from({ length: 99 }, (_, index) => ({
          organizationId,
          brandProfileId,
          name: `Existing ${index}`,
          hashtags: ['one'],
        })),
      });

      const results = await Promise.allSettled([
        repository.createHashtagSet(organizationId, brandProfileId, { name: 'New A', hashtags: ['one'] }),
        repository.createHashtagSet(organizationId, brandProfileId, { name: 'New B', hashtags: ['two'] }),
      ]);

      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.filter((result) => result.status === 'rejected');
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ status: 400 });
      expect(await prisma.brandHashtagSet.count({ where: { organizationId, brandProfileId } })).toBe(100);
    } finally {
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});
