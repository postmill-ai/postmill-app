import { describe, it, expect, vi } from 'vitest';
import { CampaignItemRepository } from './campaign-item.repository';

function makeRepo() {
  const item = { model: { campaignItem: {} } };
  const post = {
    model: {
      post: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    },
  };
  return {
    repo: new CampaignItemRepository(item as any, post as any),
    updateMany: post.model.post.updateMany,
  };
}

describe('CampaignItemRepository.setPostCampaign', () => {
  it('scopes the update to the org and excludes soft-deleted posts', async () => {
    const { repo, updateMany } = makeRepo();

    await repo.setPostCampaign('org1', 'p1', 'c1');

    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'p1', organizationId: 'org1', deletedAt: null },
      data: { campaignId: 'c1' },
    });
  });

  it('returns the match count so callers can detect missing/foreign/deleted targets', async () => {
    const { repo, updateMany } = makeRepo();
    updateMany.mockResolvedValue({ count: 0 });

    const result = await repo.setPostCampaign('org1', 'foreign-p', 'c1');

    expect(result).toEqual({ count: 0 });
  });
});
