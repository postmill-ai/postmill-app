import { describe, it, expect, vi } from 'vitest';
import { CampaignItemRepository } from './campaign-item.repository';

function makeRepo() {
  const item = { model: { campaignItem: {} } };
  const findFirst = vi.fn().mockResolvedValue({
    campaignId: null,
    state: 'PUBLISHED',
  });
  const post = {
    model: {
      post: {
        findFirst,
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    },
  };
  return {
    repo: new CampaignItemRepository(item as any, post as any),
    findFirst,
    updateMany: post.model.post.updateMany,
  };
}

describe('CampaignItemRepository.setPostCampaign', () => {
  it('scopes the update to the org and excludes soft-deleted posts', async () => {
    const { repo, findFirst, updateMany } = makeRepo();

    await repo.setPostCampaign('org1', 'p1', 'c1');

    expect(findFirst).toHaveBeenCalledWith({
      where: { id: 'p1', organizationId: 'org1', deletedAt: null },
      select: { campaignId: true, state: true },
    });
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'p1', organizationId: 'org1', deletedAt: null },
      data: { campaignId: 'c1' },
    });
  });

  it('returns a detached draft to pending approval when tagging it into a campaign', async () => {
    const { repo, findFirst, updateMany } = makeRepo();
    findFirst.mockResolvedValue({ campaignId: null, state: 'DRAFT' });

    await repo.setPostCampaign('org1', 'p1', 'c1');

    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'p1', organizationId: 'org1', deletedAt: null },
      data: {
        campaignId: 'c1',
        approvalStatus: 'pending',
        approvedById: null,
        approvedAt: null,
        clientApprovedBy: null,
        clientApprovedAt: null,
        clientChangesRequestedBy: null,
        clientChangesRequestedAt: null,
        clientChangeNote: null,
      },
    });
  });

  it('returns an approved draft to pending approval when moving it to another campaign', async () => {
    const { repo, findFirst, updateMany } = makeRepo();
    findFirst.mockResolvedValue({ campaignId: 'c1', state: 'DRAFT' });

    await repo.setPostCampaign('org1', 'p1', 'c2');

    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'p1', organizationId: 'org1', deletedAt: null },
      data: {
        campaignId: 'c2',
        approvalStatus: 'pending',
        approvedById: null,
        approvedAt: null,
        clientApprovedBy: null,
        clientApprovedAt: null,
        clientChangesRequestedBy: null,
        clientChangesRequestedAt: null,
        clientChangeNote: null,
      },
    });
  });

  it.each([
    ['PUBLISHED', 'a published post'],
    ['QUEUE', 'a queued post'],
    ['ERROR', 'a failed post'],
  ] as const)(
    'clears approval state without setting pending when tagging %s onto another campaign',
    async (state) => {
      const { repo, findFirst, updateMany } = makeRepo();
      findFirst.mockResolvedValue({ campaignId: 'c1', state });

      await repo.setPostCampaign('org1', 'p1', 'c2');

      expect(updateMany).toHaveBeenCalledWith({
        where: { id: 'p1', organizationId: 'org1', deletedAt: null },
        data: {
          campaignId: 'c2',
          approvalStatus: null,
          approvedById: null,
          approvedAt: null,
          clientApprovedBy: null,
          clientApprovedAt: null,
          clientChangesRequestedBy: null,
          clientChangesRequestedAt: null,
          clientChangeNote: null,
        },
      });
    }
  );

  it('keeps approval state when tagging the same campaign', async () => {
    const { repo, findFirst, updateMany } = makeRepo();
    findFirst.mockResolvedValue({ campaignId: 'c1', state: 'DRAFT' });

    await repo.setPostCampaign('org1', 'p1', 'c1');

    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'p1', organizationId: 'org1', deletedAt: null },
      data: { campaignId: 'c1' },
    });
  });

  it('returns the match count so callers can detect missing/foreign/deleted targets', async () => {
    const { repo, findFirst, updateMany } = makeRepo();
    findFirst.mockResolvedValue(null);
    updateMany.mockResolvedValue({ count: 0 });

    const result = await repo.setPostCampaign('org1', 'foreign-p', 'c1');

    expect(result).toEqual({ count: 0 });
  });

  it('clears campaign approval state when detaching a post', async () => {
    const { repo, updateMany } = makeRepo();

    await repo.setPostCampaign('org1', 'p1', null);

    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'p1', organizationId: 'org1', deletedAt: null },
      data: {
        campaignId: null,
        approvalStatus: null,
        approvedById: null,
        approvedAt: null,
        clientApprovedBy: null,
        clientApprovedAt: null,
        clientChangesRequestedBy: null,
        clientChangesRequestedAt: null,
        clientChangeNote: null,
      },
    });
  });
});

function makeRepository(deleteMany: ReturnType<typeof vi.fn>) {
  const repository = Object.create(
    CampaignItemRepository.prototype,
  ) as CampaignItemRepository;
  (repository as any)._item = { model: { campaignItem: { deleteMany } } };
  return repository;
}

describe('CampaignItemRepository.deleteExpired', () => {
  it('keeps tags for 30 full days after the last UTC day and never purges ongoing campaigns', async () => {
    const campaigns = [
      { endDate: new Date('2026-12-10T00:00:00.000Z') },
      { endDate: null },
    ];

    // Mirror the Prisma predicate so the fake query behaves like the database.
    const deleteMany = vi.fn().mockImplementation(async ({ where }: any) => {
      const endDate = where.campaign.endDate;
      return {
        count: campaigns.filter(
          (campaign) =>
            campaign.endDate !== null &&
            endDate.not === null &&
            campaign.endDate < endDate.lt,
        ).length,
      };
    });
    const repository = makeRepository(deleteMany);

    await expect(
      repository.deleteExpired(30, new Date('2027-01-09T03:00:00.000Z')),
    ).resolves.toEqual({ count: 0 });
    await expect(
      repository.deleteExpired(30, new Date('2027-01-10T03:00:00.000Z')),
    ).resolves.toEqual({ count: 1 });

    expect(deleteMany).toHaveBeenNthCalledWith(1, {
      where: {
        campaign: {
          endDate: {
            not: null,
            lt: new Date('2026-12-09T03:00:00.000Z'),
          },
        },
      },
    });
    expect(deleteMany).toHaveBeenNthCalledWith(2, {
      where: {
        campaign: {
          endDate: {
            not: null,
            lt: new Date('2026-12-10T03:00:00.000Z'),
          },
        },
      },
    });
  });
});
