import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BrandsRepository } from './brands.repository';
import { MAX_HASHTAG_SETS_PER_BRAND } from '@postmill-ai/helpers/utils/hashtags';

function makeModel() {
  return {
    $queryRaw: vi.fn().mockResolvedValue([{ id: 'org-1' }]),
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
  // The transaction client is the same mock as the base client: assertions and
  // the shared $queryRaw lock mock stay on `model`.
  const transaction = {
    model: {
      $transaction: vi.fn(async (work: (tx: unknown) => Promise<unknown>) => work(model)),
    },
  };
  return {
    repo: new BrandsRepository(
      { model } as any,
      { model } as any,
      transaction as any,
    ),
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
        orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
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
        select: { id: true },
      });
      expect(model.aIBrandProfile.updateMany).not.toHaveBeenCalled();
      expect(model.aIBrandProfile.update).not.toHaveBeenCalled();
    });

    it('locks the organization row, unsets other defaults and marks the brand default', async () => {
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

      // A single transaction that first takes the per-org lock serializes
      // concurrent default switches.
      expect(model.$queryRaw).toHaveBeenCalledTimes(1);
      expect(model.aIBrandProfile.updateMany).toHaveBeenCalledWith({
        where: { organizationId: 'org-1', isDefault: true, id: { not: 'brand-1' } },
        data: { isDefault: false },
      });
      expect(model.aIBrandProfile.update).toHaveBeenCalledWith({
        where: { id: 'brand-1', organizationId: 'org-1' },
        data: { isDefault: true },
      });
      expect(result).toEqual({ id: 'brand-1', isDefault: true });
    });
  });

  describe('getDefaultBrand', () => {
    it('picks deterministically (createdAt, id) instead of an arbitrary row', async () => {
      const { repo, model } = makeRepo();
      model.aIBrandProfile.findFirst.mockResolvedValue({ id: 'brand-1' });

      await repo.getDefaultBrand('org-1');

      expect(model.aIBrandProfile.findFirst).toHaveBeenCalledWith({
        where: { organizationId: 'org-1', isDefault: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
    });
  });

  describe('createBrand', () => {
    it('marks the first brand of an org as default inside the org lock', async () => {
      const { repo, model } = makeRepo();
      model.aIBrandProfile.findFirst.mockResolvedValue(null);
      model.aIBrandProfile.create.mockResolvedValue({ id: 'brand-1', isDefault: true });
      model.aIBrandProfile.findMany.mockResolvedValue([]);

      await repo.createBrand('org-1', { name: 'My Brand' });

      expect(model.$queryRaw).toHaveBeenCalledTimes(1);
      expect(model.aIBrandProfile.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ organizationId: 'org-1', name: 'My Brand', isDefault: true }),
      });
    });

    it('does not mark later brands default, even when a caller asks for it', async () => {
      const { repo, model } = makeRepo();
      model.aIBrandProfile.findFirst.mockResolvedValue({ id: 'brand-1' });
      model.aIBrandProfile.create.mockResolvedValue({ id: 'brand-2', isDefault: false });
      model.aIBrandProfile.findMany.mockResolvedValue([{ id: 'brand-1' }]);

      await repo.createBrand('org-1', { name: 'Second', isDefault: true });

      expect(model.aIBrandProfile.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ organizationId: 'org-1', name: 'Second', isDefault: false }),
      });
    });

    it('promotes the new brand when the org has brands but lost its default', async () => {
      const { repo, model } = makeRepo();
      model.aIBrandProfile.findFirst.mockResolvedValue(null);
      model.aIBrandProfile.create.mockResolvedValue({ id: 'brand-new', isDefault: true });
      model.aIBrandProfile.findMany.mockResolvedValue([]);

      await repo.createBrand('org-1', { name: 'Recovered' });

      expect(model.aIBrandProfile.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ name: 'Recovered', isDefault: true }),
      });
    });

    it('collapses legacy duplicate defaults to the earliest row', async () => {
      const { repo, model } = makeRepo();
      model.aIBrandProfile.findFirst.mockResolvedValue({ id: 'brand-1' });
      model.aIBrandProfile.create.mockResolvedValue({ id: 'brand-3', isDefault: false });
      model.aIBrandProfile.findMany.mockResolvedValue([
        { id: 'brand-1' },
        { id: 'brand-2' },
      ]);

      await repo.createBrand('org-1', { name: 'Third' });

      expect(model.aIBrandProfile.updateMany).toHaveBeenCalledWith({
        where: { organizationId: 'org-1', isDefault: true, id: { not: 'brand-1' } },
        data: { isDefault: false },
      });
    });
  });

  describe('upsertDefaultBrand', () => {
    it('updates the existing default in the same locked transaction', async () => {
      const { repo, model } = makeRepo();
      model.aIBrandProfile.findFirst.mockResolvedValue({ id: 'brand-1' });
      model.aIBrandProfile.findMany.mockResolvedValue([{ id: 'brand-1' }]);
      model.aIBrandProfile.update.mockResolvedValue({ id: 'brand-1' });

      await repo.upsertDefaultBrand('org-1', { instructions: 'Be helpful' });

      expect(model.$queryRaw).toHaveBeenCalledTimes(1);
      expect(model.aIBrandProfile.update).toHaveBeenCalledWith({
        where: { id: 'brand-1', organizationId: 'org-1' },
        data: { instructions: 'Be helpful' },
      });
      expect(model.aIBrandProfile.create).not.toHaveBeenCalled();
    });

    it('creates the default brand when the org has none', async () => {
      const { repo, model } = makeRepo();
      model.aIBrandProfile.findFirst.mockResolvedValue(null);
      model.aIBrandProfile.findMany.mockResolvedValue([]);
      model.aIBrandProfile.create.mockResolvedValue({ id: 'brand-new', isDefault: true });

      await repo.upsertDefaultBrand('org-1', { instructions: 'Be concise' });

      expect(model.aIBrandProfile.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          organizationId: 'org-1',
          name: 'Default Brand',
          instructions: 'Be concise',
          isDefault: true,
        }),
      });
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

    it('never flips isDefault through a plain update', async () => {
      const { repo, model } = makeRepo();
      model.aIBrandProfile.findFirst.mockResolvedValue({ id: 'brand-1', organizationId: 'org-1' });
      model.aIBrandProfile.update.mockResolvedValue({ id: 'brand-1' });

      await repo.updateBrand('org-1', 'brand-1', { name: 'Renamed', isDefault: true });

      expect(model.aIBrandProfile.update).toHaveBeenCalledWith({
        where: { id: 'brand-1', organizationId: 'org-1' },
        data: { name: 'Renamed' },
      });
    });
  });

  describe('deleteBrand', () => {
    it('returns null and does not delete when the brand belongs to another org', async () => {
      const { repo, model } = makeRepo();
      model.aIBrandProfile.findFirst.mockResolvedValue(null);

      const result = await repo.deleteBrand('org-1', 'foreign-brand');

      expect(result).toBeNull();
      expect(model.aIBrandProfile.delete).not.toHaveBeenCalled();
    });

    it('scopes the delete by organizationId', async () => {
      const { repo, model } = makeRepo();
      model.aIBrandProfile.findFirst
        .mockResolvedValueOnce({ id: 'brand-2', organizationId: 'org-1', isDefault: false })
        .mockResolvedValueOnce({ id: 'brand-1' });
      model.aIBrandProfile.delete.mockResolvedValue({ id: 'brand-2' });
      model.aIBrandProfile.findMany.mockResolvedValue([{ id: 'brand-1' }]);

      await repo.deleteBrand('org-1', 'brand-2');

      expect(model.aIBrandProfile.delete).toHaveBeenCalledWith({
        where: { id: 'brand-2', organizationId: 'org-1' },
      });
    });

    it('promotes the earliest remaining brand when the default is deleted', async () => {
      const { repo, model } = makeRepo();
      model.aIBrandProfile.findFirst
        .mockResolvedValueOnce({ id: 'brand-1', organizationId: 'org-1', isDefault: true })
        .mockResolvedValueOnce(null) // no default survives
        .mockResolvedValueOnce({ id: 'brand-2' }); // first remaining brand
      model.aIBrandProfile.delete.mockResolvedValue({ id: 'brand-1' });
      model.aIBrandProfile.update.mockResolvedValue({ id: 'brand-2', isDefault: true });

      const result = await repo.deleteBrand('org-1', 'brand-1');

      expect(result).toEqual({ id: 'brand-1' });
      expect(model.aIBrandProfile.update).toHaveBeenCalledWith({
        where: { id: 'brand-2', organizationId: 'org-1' },
        data: { isDefault: true },
      });
    });

    it('leaves no default when the last brand is deleted', async () => {
      const { repo, model } = makeRepo();
      model.aIBrandProfile.findFirst
        .mockResolvedValueOnce({ id: 'brand-1', organizationId: 'org-1', isDefault: true })
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);
      model.aIBrandProfile.delete.mockResolvedValue({ id: 'brand-1' });

      const result = await repo.deleteBrand('org-1', 'brand-1');

      expect(result).toEqual({ id: 'brand-1' });
      expect(model.aIBrandProfile.update).not.toHaveBeenCalled();
    });

    it('promotes a survivor when a non-default delete leaves the org without one', async () => {
      const { repo, model } = makeRepo();
      model.aIBrandProfile.findFirst
        .mockResolvedValueOnce({ id: 'brand-2', organizationId: 'org-1', isDefault: false })
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 'brand-1' });
      model.aIBrandProfile.delete.mockResolvedValue({ id: 'brand-2' });
      model.aIBrandProfile.update.mockResolvedValue({ id: 'brand-1', isDefault: true });

      await repo.deleteBrand('org-1', 'brand-2');

      expect(model.aIBrandProfile.update).toHaveBeenCalledWith({
        where: { id: 'brand-1', organizationId: 'org-1' },
        data: { isDefault: true },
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
      const { repo, model, transaction } = makeRepo();
      model.aIBrandProfile.findFirst.mockResolvedValue({
        id: 'brand-1',
        organizationId: 'org-1',
        isDefault: true,
        customFonts: [],
      });
      model.aIBrandProfile.update.mockResolvedValue({});

      const result = await repo.addCustomFont('org-1', font);

      expect(transaction.model.$transaction).toHaveBeenCalledTimes(1);
      expect(model.$queryRaw).toHaveBeenCalledTimes(1);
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
