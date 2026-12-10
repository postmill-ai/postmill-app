import { describe, expect, it, vi } from 'vitest';
import { CampaignItemRepository } from './campaign-item.repository';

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
