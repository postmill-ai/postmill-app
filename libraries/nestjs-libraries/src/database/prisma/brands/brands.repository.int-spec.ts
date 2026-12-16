import { inject } from 'vitest';
import { randomUUID } from 'crypto';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { BrandsRepository } from './brands.repository';

function makeRepository(prisma: ReturnType<typeof getTestPrisma>) {
  return new BrandsRepository(
    new PrismaRepository<'aIBrandProfile'>(prisma as unknown as PrismaService),
    new PrismaRepository<'brandHashtagSet'>(prisma as unknown as PrismaService),
    new PrismaTransaction(prisma as unknown as PrismaService),
  );
}

const uniqueId = (prefix: string) => `${prefix}-${randomUUID()}`;

describe('BrandsRepository — one default brand per org (integration)', () => {
  it('keeps exactly one default when first brands are created concurrently', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = makeRepository(prisma);
    const organizationId = uniqueId('brand-race-create');
    try {
      await prisma.organization.create({ data: { id: organizationId, name: 'Brand race org' } });

      const results = await Promise.allSettled(
        Array.from({ length: 8 }, (_, index) =>
          repository.createBrand(organizationId, { name: `Brand ${index}` }),
        ),
      );

      expect(results.filter((result) => result.status === 'rejected')).toEqual([]);
      const brands = await prisma.aIBrandProfile.findMany({ where: { organizationId } });
      expect(brands).toHaveLength(8);
      expect(brands.filter((brand) => brand.isDefault)).toHaveLength(1);
    } finally {
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });

  it('keeps exactly one default when two default switches race', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = makeRepository(prisma);
    const organizationId = uniqueId('brand-race-switch');
    try {
      await prisma.organization.create({ data: { id: organizationId, name: 'Brand switch org' } });
      const first = await repository.createBrand(organizationId, { name: 'First' });
      const second = await repository.createBrand(organizationId, { name: 'Second' });

      await Promise.all([
        repository.setBrandAsDefault(organizationId, first.id),
        repository.setBrandAsDefault(organizationId, second.id),
      ]);

      const brands = await prisma.aIBrandProfile.findMany({ where: { organizationId } });
      const defaults = brands.filter((brand) => brand.isDefault);
      expect(defaults).toHaveLength(1);
      expect([first.id, second.id]).toContain(defaults[0].id);
    } finally {
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });

  it('keeps exactly one default when a default delete races a create', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = makeRepository(prisma);
    const organizationId = uniqueId('brand-race-delete');
    try {
      await prisma.organization.create({ data: { id: organizationId, name: 'Brand delete org' } });
      const first = await repository.createBrand(organizationId, { name: 'First' });
      await repository.createBrand(organizationId, { name: 'Second' });

      await Promise.all([
        repository.deleteBrand(organizationId, first.id),
        repository.createBrand(organizationId, { name: 'Third' }),
      ]);

      const brands = await prisma.aIBrandProfile.findMany({ where: { organizationId } });
      expect(brands).toHaveLength(2);
      expect(brands.filter((brand) => brand.isDefault)).toHaveLength(1);
    } finally {
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });

  it('promotes the earliest remaining brand when the default is deleted', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = makeRepository(prisma);
    const organizationId = uniqueId('brand-delete-promote');
    try {
      await prisma.organization.create({ data: { id: organizationId, name: 'Brand promote org' } });
      const first = await repository.createBrand(organizationId, { name: 'First' });
      const second = await repository.createBrand(organizationId, { name: 'Second' });
      const third = await repository.createBrand(organizationId, { name: 'Third' });

      await repository.deleteBrand(organizationId, first.id);

      const defaultBrand = await repository.getDefaultBrand(organizationId);
      expect(defaultBrand?.id).toBe(second.id);
      const brands = await prisma.aIBrandProfile.findMany({ where: { organizationId } });
      expect(brands.map((brand) => brand.id).sort()).toEqual([second.id, third.id].sort());
      expect(brands.filter((brand) => brand.isDefault)).toHaveLength(1);
    } finally {
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });

  it('reads duplicate legacy defaults deterministically and collapses them on the next write', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = makeRepository(prisma);
    const organizationId = uniqueId('brand-legacy-dupes');
    const olderId = uniqueId('brand-older');
    const newerId = uniqueId('brand-newer');
    try {
      await prisma.organization.create({ data: { id: organizationId, name: 'Brand legacy org' } });
      // Simulate rows written before the invariant existed: two defaults.
      await prisma.aIBrandProfile.create({
        data: {
          id: olderId,
          organizationId,
          name: 'Older default',
          isDefault: true,
          createdAt: new Date('2026-01-01T00:00:00Z'),
        },
      });
      await prisma.aIBrandProfile.create({
        data: {
          id: newerId,
          organizationId,
          name: 'Newer default',
          isDefault: true,
          createdAt: new Date('2026-02-01T00:00:00Z'),
        },
      });

      for (let attempt = 0; attempt < 3; attempt++) {
        const defaultBrand = await repository.getDefaultBrand(organizationId);
        expect(defaultBrand?.id).toBe(olderId);
      }

      await repository.createBrand(organizationId, { name: 'Fresh' });

      const brands = await prisma.aIBrandProfile.findMany({ where: { organizationId } });
      expect(brands.filter((brand) => brand.isDefault)).toHaveLength(1);
      expect(brands.find((brand) => brand.isDefault)?.id).toBe(olderId);
    } finally {
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });

  it('rolls back a failed default switch, preserving the previous default', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = makeRepository(prisma);
    const organizationId = uniqueId('brand-rollback-switch');
    const trigger = 'brand_default_switch_fail';
    try {
      await prisma.organization.create({ data: { id: organizationId, name: 'Brand rollback org' } });
      const first = await repository.createBrand(organizationId, { name: 'First' });
      const second = await repository.createBrand(organizationId, { name: 'Second' });

      await prisma.$executeRawUnsafe(`
        CREATE OR REPLACE FUNCTION ${trigger}() RETURNS trigger AS $$
        BEGIN
          IF NEW.id = '${second.id}' AND NEW."isDefault" = true THEN
            RAISE EXCEPTION 'forced default transition failure';
          END IF;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
      `);
      await prisma.$executeRawUnsafe(`
        CREATE TRIGGER ${trigger} BEFORE UPDATE ON "AIBrandProfile"
          FOR EACH ROW EXECUTE FUNCTION ${trigger}();
      `);

      await expect(repository.setBrandAsDefault(organizationId, second.id)).rejects.toThrow(
        'forced default transition failure',
      );

      const brands = await prisma.aIBrandProfile.findMany({
        where: { organizationId },
        orderBy: { createdAt: 'asc' },
      });
      expect(brands.find((brand) => brand.id === first.id)?.isDefault).toBe(true);
      expect(brands.find((brand) => brand.id === second.id)?.isDefault).toBe(false);
      expect(brands.filter((brand) => brand.isDefault)).toHaveLength(1);
    } finally {
      await prisma
        .$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${trigger} ON "AIBrandProfile"`)
        .catch(() => undefined);
      await prisma
        .$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${trigger}()`)
        .catch(() => undefined);
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });

  it('rolls back a failed delete-promotion, restoring the deleted default', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = makeRepository(prisma);
    const organizationId = uniqueId('brand-rollback-delete');
    const trigger = 'brand_default_delete_fail';
    try {
      await prisma.organization.create({ data: { id: organizationId, name: 'Brand rollback org' } });
      const first = await repository.createBrand(organizationId, { name: 'First' });
      const second = await repository.createBrand(organizationId, { name: 'Second' });

      await prisma.$executeRawUnsafe(`
        CREATE OR REPLACE FUNCTION ${trigger}() RETURNS trigger AS $$
        BEGIN
          IF NEW.id = '${second.id}' AND NEW."isDefault" = true THEN
            RAISE EXCEPTION 'forced default transition failure';
          END IF;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
      `);
      await prisma.$executeRawUnsafe(`
        CREATE TRIGGER ${trigger} BEFORE UPDATE ON "AIBrandProfile"
          FOR EACH ROW EXECUTE FUNCTION ${trigger}();
      `);

      await expect(repository.deleteBrand(organizationId, first.id)).rejects.toThrow(
        'forced default transition failure',
      );

      const brands = await prisma.aIBrandProfile.findMany({
        where: { organizationId },
        orderBy: { createdAt: 'asc' },
      });
      expect(brands.map((brand) => brand.id)).toEqual([first.id, second.id]);
      expect(brands.find((brand) => brand.id === first.id)?.isDefault).toBe(true);
      expect(brands.filter((brand) => brand.isDefault)).toHaveLength(1);
    } finally {
      await prisma
        .$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${trigger} ON "AIBrandProfile"`)
        .catch(() => undefined);
      await prisma
        .$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${trigger}()`)
        .catch(() => undefined);
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});

describe('BrandsRepository hashtag-set capacity (integration)', () => {
  it('allows only one concurrent insertion at the 100-set cap', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = makeRepository(prisma);
    const organizationId = uniqueId('hashtag-cap-org');
    const brandProfileId = uniqueId('hashtag-cap-brand');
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
