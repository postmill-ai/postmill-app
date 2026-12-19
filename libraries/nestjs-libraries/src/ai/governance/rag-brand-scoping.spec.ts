import { describe, expect, it, vi, beforeEach } from 'vitest';
import { RagService } from './rag.service';

const redis = vi.hoisted(() => {
  const value: any = {
    lpush: vi.fn().mockResolvedValue(1),
    hvals: vi.fn().mockResolvedValue([]),
    hexists: vi.fn().mockResolvedValue(0),
    hget: vi.fn().mockResolvedValue(null),
    hdel: vi.fn().mockResolvedValue(0),
    eval: vi.fn().mockResolvedValue(0),
  };
  value.duplicate = vi.fn(() => value);
  return value;
});
vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({ ioRedis: redis }));

const repository = {
  getOrgRagEnabled: vi.fn(),
  setOrgRagEnabled: vi.fn(),
  getOrgContentIndexEntries: vi.fn(),
  getOrgContentIndexStatus: vi.fn(),
  getOrgContentIndexItemsPage: vi.fn(),
  countOrgContentIndexItems: vi.fn(),
  findContentHash: vi.fn(),
  allocateSourceVersion: vi.fn().mockResolvedValue(1n),
  getCurrentSourceVersion: vi.fn().mockResolvedValue(1n),
  replaceSourceChunks: vi.fn(),
  ensurePgvectorTable: vi.fn(),
  textSearchTerms: vi.fn(),
  textSearchRecent: vi.fn(),
  vectorSearch: vi.fn(),
  findChunksForBm25: vi.fn(),
  deleteContentIndexEntries: vi.fn(),
};
const brands = { getBrandStrict: vi.fn(), getBrandOwnedStrict: vi.fn() };
const settingsManager = { getSettings: vi.fn() };
const modelProvider = {
  embeddingModel: vi.fn().mockResolvedValue(null),
  resolveEmbeddingModel: vi.fn().mockResolvedValue({
    providerId: 'openai',
    modelId: 'text-embedding-3-small',
  }),
  resolveConfigForScope: vi.fn().mockResolvedValue({ providerId: 'openai', modelId: 'embed' }),
};

const createService = () => new RagService(
  {} as any,
  repository as any,
  modelProvider as any,
  settingsManager as any,
  {} as any,
  { recordSpend: vi.fn(), checkBudget: vi.fn() } as any,
  brands as any,
);

describe('RAG organization and Brand Kit scoping', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    repository.getOrgRagEnabled.mockResolvedValue(null);
    repository.getOrgContentIndexEntries.mockResolvedValue([]);
    repository.getOrgContentIndexStatus.mockResolvedValue({ indexedItems: 0, lastIndexed: null });
    repository.getOrgContentIndexItemsPage.mockResolvedValue([]);
    repository.countOrgContentIndexItems.mockResolvedValue(0);
    repository.findContentHash.mockResolvedValue(null);
    repository.getCurrentSourceVersion.mockResolvedValue(1n);
    repository.ensurePgvectorTable.mockRejectedValue(new Error('no vector'));
    repository.textSearchTerms.mockResolvedValue([]);
    repository.textSearchRecent.mockResolvedValue([]);
    repository.vectorSearch.mockResolvedValue([]);
    repository.findChunksForBm25.mockResolvedValue([]);
    brands.getBrandStrict.mockResolvedValue({ id: 'brand-1', enabled: true });
    brands.getBrandOwnedStrict.mockResolvedValue({ id: 'brand-1', enabled: true });
    settingsManager.getSettings.mockResolvedValue({ ragSettings: { enabled: true } });
  });

  it('keeps the global operator off-switch authoritative over an org opt-in', async () => {
    repository.getOrgRagEnabled.mockResolvedValue({ ragEnabled: true });
    settingsManager.getSettings.mockResolvedValue({ ragSettings: { enabled: false } });
    await expect(createService().indexContent({
      organizationId: 'org-1', sourceType: 'text', sourceId: 'source-1', content: 'Brand fact', brandProfileId: 'brand-1',
    })).rejects.toMatchObject({ status: 400 });
    expect(redis.lpush).not.toHaveBeenCalled();
  });

  it('allows an org opt-in when the operator enables Knowledge', async () => {
    repository.getOrgRagEnabled.mockResolvedValue({ ragEnabled: true });
    await createService().indexContent({
      organizationId: 'org-1', sourceType: 'text', sourceId: 'source-1', content: 'Brand fact', brandProfileId: 'brand-1',
    });
    expect(brands.getBrandStrict).toHaveBeenCalledWith('org-1', 'brand-1');
    const queued = JSON.parse(redis.lpush.mock.calls[0][1]);
    expect(queued.brandProfileId).toBe('brand-1');
    expect(settingsManager.getSettings).toHaveBeenCalledTimes(1);
  });

  it('allows an org override to disable an otherwise globally enabled feature', async () => {
    repository.getOrgRagEnabled.mockResolvedValue({ ragEnabled: false });
    settingsManager.getSettings.mockResolvedValue({ ragSettings: { enabled: true } });
    await expect(createService().indexContent({
      organizationId: 'org-1', sourceType: 'text', sourceId: 'source-1', content: 'Brand fact',
    })).rejects.toMatchObject({ status: 400 });
  });

  it('scopes search and status to the requested Brand Kit', async () => {
    repository.getOrgRagEnabled.mockResolvedValue({ ragEnabled: true });
    repository.getOrgContentIndexStatus.mockResolvedValue({
      indexedItems: 1,
      lastIndexed: new Date('2026-01-02T00:00:00.000Z'),
    });
    const service = createService();
    await service.search({ organizationId: 'org-1', query: 'brand fact', brandProfileId: 'brand-1', limit: 2 });
    expect(repository.textSearchTerms).toHaveBeenCalledWith('org-1', ['brand', 'fact'], 2, 'brand-1');
    await expect(service.getStatus('org-1', 'brand-1')).resolves.toMatchObject({
      enabled: true,
      indexedItems: 1,
      lastIndexed: '2026-01-02T00:00:00.000Z',
    });
    expect(repository.getOrgContentIndexStatus).toHaveBeenCalledWith('org-1', 'brand-1', false);
    expect(repository.getOrgContentIndexEntries).not.toHaveBeenCalled();
  });

  it('aggregates status without loading chunk rows while listing items still pages entries', async () => {
    repository.getOrgContentIndexStatus.mockResolvedValue({
      indexedItems: 2,
      lastIndexed: new Date('2026-01-02T00:00:00.000Z'),
    });
    repository.getOrgContentIndexItemsPage.mockResolvedValue([
      { sourceType: 'text', sourceId: 'source-1', indexedDate: new Date('2026-01-02'), chunkCount: 2, charCount: 2 },
      { sourceType: 'post', sourceId: 'source-2', indexedDate: new Date('2026-01-02'), chunkCount: 1, charCount: 1 },
    ]);
    repository.countOrgContentIndexItems.mockResolvedValue(2);
    const service = createService();

    await expect(service.getStatus('org-1', 'brand-1')).resolves.toMatchObject({
      indexedItems: 2,
      lastIndexed: '2026-01-02T00:00:00.000Z',
    });
    expect(repository.getOrgContentIndexStatus).toHaveBeenCalledWith('org-1', 'brand-1', false);
    expect(repository.getOrgContentIndexEntries).not.toHaveBeenCalled();

    await expect(service.getItems('org-1', { brandProfileId: 'brand-1' })).resolves.toMatchObject({
      total: 2,
      items: [
        { sourceId: 'source-1', sourceType: 'text', chunkCount: 2, charCount: 2 },
        { sourceId: 'source-2', sourceType: 'post', chunkCount: 1, charCount: 1 },
      ],
    });
    expect(repository.getOrgContentIndexEntries).not.toHaveBeenCalled();
    expect(repository.getOrgContentIndexItemsPage).toHaveBeenCalledWith('org-1', {
      sourceType: undefined,
      brandProfileId: 'brand-1',
      unassigned: undefined,
      offset: 0,
      limit: 20,
    });
    expect(repository.countOrgContentIndexItems).toHaveBeenCalledWith('org-1', {
      sourceType: undefined,
      brandProfileId: 'brand-1',
      unassigned: undefined,
    });
  });

  it('passes the legacy unassigned scope to the status aggregation', async () => {
    repository.getOrgContentIndexStatus.mockResolvedValue({ indexedItems: 1, lastIndexed: null });
    const service = createService();

    await expect(service.getStatus('org-1', undefined, true)).resolves.toMatchObject({
      indexedItems: 1,
      lastIndexed: null,
    });
    expect(repository.getOrgContentIndexStatus).toHaveBeenCalledWith('org-1', undefined, true);
    expect(repository.getOrgContentIndexEntries).not.toHaveBeenCalled();
  });

  it('pushes source filtering and pagination into the repository without loading chunk text', async () => {
    repository.getOrgContentIndexItemsPage.mockResolvedValue([
      { sourceType: 'text', sourceId: 'source-1', indexedDate: new Date('2026-01-02'), chunkCount: 1, charCount: 4 },
    ]);
    repository.countOrgContentIndexItems.mockResolvedValue(5);
    const service = createService();

    await expect(service.getItems('org-1', {
      sourceType: 'text',
      brandProfileId: 'brand-1',
      offset: 1,
      limit: 1,
    })).resolves.toEqual({
      items: [{
        sourceId: 'source-1',
        sourceType: 'text',
        indexedDate: '2026-01-02T00:00:00.000Z',
        chunkCount: 1,
        charCount: 4,
      }],
      total: 5,
      offset: 1,
      limit: 1,
    });
    expect(repository.getOrgContentIndexItemsPage).toHaveBeenCalledWith('org-1', {
      sourceType: 'text',
      brandProfileId: 'brand-1',
      unassigned: undefined,
      offset: 1,
      limit: 1,
    });
    expect(repository.countOrgContentIndexItems).toHaveBeenCalledWith('org-1', {
      sourceType: 'text',
      brandProfileId: 'brand-1',
      unassigned: undefined,
    });
    expect(repository.getOrgContentIndexEntries).not.toHaveBeenCalled();
  });

  it('keeps identical source ids independent across Brand Kits', async () => {
    repository.getOrgRagEnabled.mockResolvedValue({ ragEnabled: true });
    const service = createService();
    for (const brandProfileId of ['brand-1', 'brand-2']) {
      await service.indexContent({
        organizationId: 'org-1', sourceType: 'text', sourceId: 'shared', content: 'Brand fact', brandProfileId,
      });
    }
    const queued = redis.lpush.mock.calls.map((call) => JSON.parse(call[1]));
    expect(queued.map((item) => item.sourceId)).toEqual([
      'brand:brand-1:shared', 'brand:brand-2:shared',
    ]);
    expect(repository.findContentHash).toHaveBeenNthCalledWith(1, 'org-1', 'text', 'brand:brand-1:shared');
    expect(repository.findContentHash).toHaveBeenNthCalledWith(2, 'org-1', 'text', 'brand:brand-2:shared');
  });

  it('returns public source ids while searching, listing, and deleting scoped storage ids', async () => {
    repository.getOrgRagEnabled.mockResolvedValue({ ragEnabled: true });
    repository.textSearchTerms.mockResolvedValue([
      { text: 'Fact', sourceType: 'text', sourceId: 'brand:brand-1:shared', score: 1 },
    ]);
    repository.getOrgContentIndexItemsPage.mockResolvedValue([
      { sourceType: 'text', sourceId: 'brand:brand-1:shared', indexedDate: new Date('2026-01-01'), chunkCount: 1, charCount: 4 },
    ]);
    repository.countOrgContentIndexItems.mockResolvedValue(1);
    const service = createService();
    await expect(service.search({ organizationId: 'org-1', query: 'fact', brandProfileId: 'brand-1' }))
      .resolves.toEqual([{ text: 'Fact', sourceType: 'text', sourceId: 'shared', score: 1 }]);
    await expect(service.getItems('org-1', { brandProfileId: 'brand-1' }))
      .resolves.toMatchObject({ items: [{ sourceId: 'shared' }] });
    await service.deleteItem('org-1', 'text', 'shared', 'brand-1');
    expect(repository.deleteContentIndexEntries).toHaveBeenCalledWith(
      'org-1', 'text', 'brand:brand-1:shared', 'brand-1', false,
    );
  });

  it('lists and deletes only legacy unassigned rows without leaking brand prefixes', async () => {
    repository.getOrgContentIndexItemsPage.mockResolvedValue([
      { sourceType: 'text', sourceId: 'legacy-shared', indexedDate: new Date('2026-01-01'), chunkCount: 1, charCount: 6 },
    ]);
    repository.countOrgContentIndexItems.mockResolvedValue(1);
    repository.textSearchTerms.mockResolvedValue([
      { text: 'Fact', sourceType: 'text', sourceId: 'brand:brand-1:shared', score: 1 },
    ]);
    const service = createService();
    await expect(service.getItems('org-1', { unassigned: true })).resolves.toMatchObject({
      items: [{ sourceId: 'legacy-shared' }],
    });
    expect(repository.getOrgContentIndexItemsPage).toHaveBeenCalledWith('org-1', {
      sourceType: undefined,
      brandProfileId: undefined,
      unassigned: true,
      offset: 0,
      limit: 20,
    });
    expect(repository.countOrgContentIndexItems).toHaveBeenCalledWith('org-1', {
      sourceType: undefined,
      brandProfileId: undefined,
      unassigned: true,
    });
    await service.deleteItem('org-1', 'text', 'legacy-shared', undefined, true);
    expect(repository.deleteContentIndexEntries).toHaveBeenCalledWith('org-1', 'text', 'legacy-shared', undefined, true);
    await expect(service.search({ organizationId: 'org-1', query: 'fact' }))
      .resolves.toEqual([{ text: 'Fact', sourceType: 'text', sourceId: 'shared', score: 1 }]);
  });

  it('persists false as an org override rather than converting it to inherit', async () => {
    await createService().setOrgRagEnabled('org-1', false);
    expect(repository.setOrgRagEnabled).toHaveBeenCalledWith('org-1', false);
  });
});
