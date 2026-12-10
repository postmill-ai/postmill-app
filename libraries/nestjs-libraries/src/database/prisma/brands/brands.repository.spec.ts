import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BrandsRepository } from './brands.repository';
import { MAX_HASHTAG_SETS_PER_BRAND } from '@postmill-ai/helpers/utils/hashtags';

function makeModel() {
  return {
    aIBrandProfile: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      delete: vi.fn(),
      count: vi.fn(),
    },
    brandHashtagSet: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      count: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
  };
}

function makeRepo(model = makeModel()) {
  const transaction = {
    model: { $transaction: vi.fn(async (callback) => callback(model)) },
  };
  return {
    repo: new BrandsRepository({ model } as any, { model } as any, transaction as any),
    model,
    transaction,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('BrandsRepository — tenant isolation', () => {
  describe('getBrandSummaries', () => {
    it('keeps the org ordering and counts only live templates', async () => {
      const { repo, model } = makeRepo();
      await repo.getBrandSummaries('org-1');

      expect(model.aIBrandProfile.findMany).toHaveBeenCalledWith({
        where: { organizationId: 'org-1' },
        orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
        include: {
          _count: {
            select: {
              designTemplates: { where: { deletedAt: null } },
            },
          },
        },
      });
    });
  });

  describe('setBrandAsDefault', () => {
    it('returns null and does not update when the brand belongs to another org', async () => {
      const { repo, model } = makeRepo();
      model.aIBrandProfile.findFirst.mockResolvedValue(null);

      const result = await repo.setBrandAsDefault('org-1', 'foreign-brand');

      expect(result).toBeNull();
      expect(model.aIBrandProfile.findFirst).toHaveBeenCalledWith({
        where: { id: 'foreign-brand', organizationId: 'org-1' },
      });
      expect(model.aIBrandProfile.updateMany).not.toHaveBeenCalled();
      expect(model.aIBrandProfile.update).not.toHaveBeenCalled();
    });

    it('unsets defaults within the org and marks the matching brand as default', async () => {
      const { repo, model } = makeRepo();
      model.aIBrandProfile.findFirst.mockResolvedValue({
        id: 'brand-1',
        organizationId: 'org-1',
      });
      model.aIBrandProfile.updateMany.mockResolvedValue({ count: 1 });
      model.aIBrandProfile.update.mockResolvedValue({
        id: 'brand-1',
        isDefault: true,
      });

      const result = await repo.setBrandAsDefault('org-1', 'brand-1');

      expect(model.aIBrandProfile.findFirst).toHaveBeenCalledWith({
        where: { id: 'brand-1', organizationId: 'org-1' },
      });
      expect(model.aIBrandProfile.updateMany).toHaveBeenCalledWith({
        where: { organizationId: 'org-1', isDefault: true },
        data: { isDefault: false },
      });
      expect(model.aIBrandProfile.update).toHaveBeenCalledWith({
        where: { id: 'brand-1', organizationId: 'org-1' },
        data: { isDefault: true },
      });
      expect(result).toEqual({ id: 'brand-1', isDefault: true });
    });
  });

  describe('updateBrand', () => {
    it('returns null and does not update when the brand belongs to another org', async () => {
      const { repo, model } = makeRepo();
      model.aIBrandProfile.findFirst.mockResolvedValue(null);

      const result = await repo.updateBrand('org-1', 'foreign-brand', {
        name: 'New name',
      });

      expect(result).toBeNull();
      expect(model.aIBrandProfile.findFirst).toHaveBeenCalledWith({
        where: { id: 'foreign-brand', organizationId: 'org-1' },
      });
      expect(model.aIBrandProfile.update).not.toHaveBeenCalled();
    });

    it('scopes the update by organizationId', async () => {
      const { repo, model } = makeRepo();
      model.aIBrandProfile.findFirst.mockResolvedValue({
        id: 'brand-1',
        organizationId: 'org-1',
      });
      model.aIBrandProfile.update.mockResolvedValue({
        id: 'brand-1',
        name: 'Updated',
      });

      await repo.updateBrand('org-1', 'brand-1', { name: 'Updated' });

      expect(model.aIBrandProfile.update).toHaveBeenCalledWith({
        where: { id: 'brand-1', organizationId: 'org-1' },
        data: { name: 'Updated' },
      });
    });
    it('passes role-bearing JSON through the org-scoped update', async () => {
      const { repo, model } = makeRepo();
      model.aIBrandProfile.findFirst.mockResolvedValue({ id: 'brand-1', organizationId: 'org-1' });
      model.aIBrandProfile.update.mockResolvedValue({ id: 'brand-1' });
      const data = {
        palette: ['#111111', { hex: '#222222', role: 'primary' as const }],
        logoFileIds: [{ fileId: 'logo-main', role: 'main' as const }],
      };

      await repo.updateBrand('org-1', 'brand-1', data);

      expect(model.aIBrandProfile.update).toHaveBeenCalledWith({
        where: { id: 'brand-1', organizationId: 'org-1' },
        data,
      });
    });
  });

  describe('deleteBrand', () => {
    it('returns null and does not delete when the brand belongs to another org', async () => {
      const { repo, model } = makeRepo();
      model.aIBrandProfile.findFirst.mockResolvedValue(null);

      const result = await repo.deleteBrand('org-1', 'foreign-brand');

      expect(result).toBeNull();
      expect(model.aIBrandProfile.findFirst).toHaveBeenCalledWith({
        where: { id: 'foreign-brand', organizationId: 'org-1' },
      });
      expect(model.aIBrandProfile.delete).not.toHaveBeenCalled();
    });

    it('scopes the delete by organizationId', async () => {
      const { repo, model } = makeRepo();
      model.aIBrandProfile.findFirst.mockResolvedValue({
        id: 'brand-1',
        organizationId: 'org-1',
      });
      model.aIBrandProfile.delete.mockResolvedValue({ id: 'brand-1' });

      await repo.deleteBrand('org-1', 'brand-1');

      expect(model.aIBrandProfile.delete).toHaveBeenCalledWith({
        where: { id: 'brand-1', organizationId: 'org-1' },
      });
    });
  });

  describe('hashtag sets', () => {
    it('lists and creates within the org and brand', async () => {
      const { repo, model } = makeRepo();
      const data = { name: 'Launch', hashtags: ['one'] };
      await repo.listHashtagSets('org-1', 'brand-1');
      await repo.countHashtagSets('org-1', 'brand-1');
      await repo.createHashtagSet('org-1', 'brand-1', data);

      expect(model.brandHashtagSet.count).toHaveBeenCalledWith({
        where: { organizationId: 'org-1', brandProfileId: 'brand-1' },
      });
      expect(model.brandHashtagSet.findMany).toHaveBeenCalledWith({
        where: { organizationId: 'org-1', brandProfileId: 'brand-1' },
        orderBy: [{ name: 'asc' }, { createdAt: 'asc' }],
      });
      expect(model.brandHashtagSet.create).toHaveBeenCalledWith({
        data: { organizationId: 'org-1', brandProfileId: 'brand-1', ...data },
      });
    });

    it('checks the cap and inserts in one serializable transaction', async () => {
      const { repo, model, transaction } = makeRepo();
      model.brandHashtagSet.count.mockResolvedValue(MAX_HASHTAG_SETS_PER_BRAND);

      await expect(repo.createHashtagSet('org-1', 'brand-1', {
        name: 'Too many',
        hashtags: ['one'],
      })).rejects.toMatchObject({ status: 400 });

      expect(transaction.model.$transaction).toHaveBeenCalledWith(expect.any(Function), {
        isolationLevel: 'Serializable',
      });
      expect(model.brandHashtagSet.create).not.toHaveBeenCalled();
    });

    it('retries serialization failures and re-checks the cap', async () => {
      const { repo, model, transaction } = makeRepo();
      transaction.model.$transaction
        .mockRejectedValueOnce({ code: 'P2034' })
        .mockImplementation(async (callback) => callback(model));
      model.brandHashtagSet.count.mockResolvedValue(MAX_HASHTAG_SETS_PER_BRAND);

      await expect(repo.createHashtagSet('org-1', 'brand-1', {
        name: 'Too many',
        hashtags: ['one'],
      })).rejects.toMatchObject({ status: 400 });

      expect(transaction.model.$transaction).toHaveBeenCalledTimes(2);
      expect(model.brandHashtagSet.count).toHaveBeenCalledTimes(1);
      expect(model.brandHashtagSet.create).not.toHaveBeenCalled();
    });

    it('does not update or delete a set outside the org and brand', async () => {
      const { repo, model } = makeRepo();
      model.brandHashtagSet.findFirst.mockResolvedValue(null);

      await expect(repo.updateHashtagSet('org-1', 'brand-1', 'foreign', { name: 'Set', hashtags: ['one'] }))
        .resolves.toBeNull();
      await expect(repo.deleteHashtagSet('org-1', 'brand-1', 'foreign')).resolves.toBeNull();
      expect(model.brandHashtagSet.findFirst).toHaveBeenCalledWith({
        where: { id: 'foreign', organizationId: 'org-1', brandProfileId: 'brand-1' },
      });
      expect(model.brandHashtagSet.update).not.toHaveBeenCalled();
      expect(model.brandHashtagSet.delete).not.toHaveBeenCalled();
    });

    it('updates and deletes only after an org-and-brand-scoped read', async () => {
      const { repo, model } = makeRepo();
      model.brandHashtagSet.findFirst.mockResolvedValue({ id: 'set-1' });
      const data = { name: 'Updated', hashtags: ['two'] };

      await repo.updateHashtagSet('org-1', 'brand-1', 'set-1', data);
      await repo.deleteHashtagSet('org-1', 'brand-1', 'set-1');

      expect(model.brandHashtagSet.update).toHaveBeenCalledWith({ where: { id: 'set-1' }, data });
      expect(model.brandHashtagSet.delete).toHaveBeenCalledWith({ where: { id: 'set-1' } });
    });
  });

  describe('addCustomFont', () => {
    const font = {
      family: 'Acme Sans',
      fileId: 'file-1',
      path: 'http://localhost/uploads/acme.ttf',
      weights: [400],
    };

    it('appends the font to the org default brand profile', async () => {
      const { repo, model } = makeRepo();
      model.aIBrandProfile.findFirst.mockResolvedValue({
        id: 'brand-1',
        organizationId: 'org-1',
        isDefault: true,
        customFonts: [],
      });
      model.aIBrandProfile.update.mockResolvedValue({});

      const result = await repo.addCustomFont('org-1', font);

      expect(model.aIBrandProfile.create).not.toHaveBeenCalled();
      expect(model.aIBrandProfile.update).toHaveBeenCalledWith({
        where: { id: 'brand-1', organizationId: 'org-1' },
        data: { customFonts: [font] },
      });
      expect(result).toEqual([font]);
    });

    it('auto-creates the default brand profile when the org has none (upload must not vanish)', async () => {
      const { repo, model } = makeRepo();
      // No default and no first brand — the pre-fix path silently returned [].
      model.aIBrandProfile.findFirst.mockResolvedValue(null);
      model.aIBrandProfile.create.mockResolvedValue({
        id: 'brand-new',
        organizationId: 'org-1',
        isDefault: true,
        customFonts: [],
      });
      model.aIBrandProfile.update.mockResolvedValue({});

      const result = await repo.addCustomFont('org-1', font);

      expect(model.aIBrandProfile.create).toHaveBeenCalledWith({
        data: { organizationId: 'org-1', name: 'Default Brand', isDefault: true },
      });
      expect(model.aIBrandProfile.update).toHaveBeenCalledWith({
        where: { id: 'brand-new', organizationId: 'org-1' },
        data: { customFonts: [font] },
      });
      expect(result).toEqual([font]);
    });
  });
});
