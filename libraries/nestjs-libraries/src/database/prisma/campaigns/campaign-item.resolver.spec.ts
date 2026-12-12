import { describe, it, expect, vi } from 'vitest';
import { CampaignItemResolverRepository } from './campaign-item.resolver';

function model() {
  return { findMany: vi.fn().mockResolvedValue([]) };
}

function makeRepo() {
  const models = {
    integration: model(),
    orgVpnConfig: model(),
    aIOrgProviderConfig: model(),
    aIBrandProfile: model(),
    storageProviderConfig: model(),
    file: model(),
    sets: model(),
    signatures: model(),
  };
  const repo = new CampaignItemResolverRepository(
    { model: { integration: models.integration } } as any,
    { model: { orgVpnConfig: models.orgVpnConfig } } as any,
    { model: { aIOrgProviderConfig: models.aIOrgProviderConfig } } as any,
    { model: { aIBrandProfile: models.aIBrandProfile } } as any,
    { model: { storageProviderConfig: models.storageProviderConfig } } as any,
    { model: { file: models.file } } as any,
    { model: { sets: models.sets } } as any,
    { model: { signatures: models.signatures } } as any
  );
  return { repo, models };
}

describe('CampaignItemResolverRepository soft-deleted sources', () => {
  it.each([
    ['INTEGRATION', 'integration'],
    ['FILE', 'file'],
    ['SIGNATURES', 'signatures'],
  ] as const)('excludes soft-deleted %s rows', async (entityType, modelKey) => {
    const { repo, models } = makeRepo();

    await repo.resolveBatch('org1', entityType as any, ['e1']);

    expect(models[modelKey].findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: ['e1'] }, organizationId: 'org1', deletedAt: null },
      })
    );
  });
});
