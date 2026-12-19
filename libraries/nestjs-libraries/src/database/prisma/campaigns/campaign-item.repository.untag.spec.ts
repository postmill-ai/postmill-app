import { describe, it, expect, vi } from 'vitest';
import { CampaignItemRepository } from './campaign-item.repository';

function makeRepo() {
  const deleteMany = vi.fn().mockResolvedValue({ count: 1 });
  const findFirst = vi.fn().mockResolvedValue({ campaignId: 'c1' });
  const item = { model: { campaignItem: { deleteMany } } };
  const post = { model: { post: { findFirst } } };

  return {
    repo: new CampaignItemRepository(item as any, post as any),
    deleteMany,
    findFirst,
  };
}

describe('CampaignItemRepository.untag', () => {
  it('scopes the delete to the campaign, org, type and id and returns the count', async () => {
    const { repo, deleteMany } = makeRepo();

    const result = await repo.untag('c1', 'org1', 'FILE', 'f1');

    expect(deleteMany).toHaveBeenCalledWith({
      where: {
        campaignId: 'c1',
        organizationId: 'org1',
        entityType: 'FILE',
        entityId: 'f1',
      },
    });
    expect(result).toEqual({ count: 1 });
  });
});

describe('CampaignItemRepository.getPostCampaignId', () => {
  it('scopes the read to the org and excludes soft-deleted posts', async () => {
    const { repo, findFirst } = makeRepo();

    await expect(repo.getPostCampaignId('org1', 'p1')).resolves.toBe('c1');

    expect(findFirst).toHaveBeenCalledWith({
      where: { id: 'p1', organizationId: 'org1', deletedAt: null },
      select: { campaignId: true, state: true },
    });
  });

  it('returns null when the post is missing, foreign, or soft-deleted', async () => {
    const { repo, findFirst } = makeRepo();
    findFirst.mockResolvedValue(null);

    await expect(repo.getPostCampaignId('org1', 'gone')).resolves.toBeNull();
  });
});
