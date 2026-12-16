import { describe, it, expect, vi } from 'vitest';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { CampaignsRepository } from './campaigns.repository';

dayjs.extend(utc);

function makeRepo() {
  const campaign = {
    findMany: vi.fn().mockResolvedValue([]),
  };
  return {
    repo: new CampaignsRepository({ campaign } as any),
    campaign,
  };
}

describe('CampaignsRepository.findActiveCampaigns', () => {
  it('excludes archived campaigns in the query before applying the result limit', async () => {
    const { repo, campaign } = makeRepo();

    await repo.findActiveCampaigns('org-1', 4);

    const query = campaign.findMany.mock.calls[0][0];
    expect(query.where).toMatchObject({
      organizationId: 'org-1',
      deletedAt: null,
      archived: false,
    });
    expect(query.where.OR).toEqual([
      { endDate: null },
      { endDate: { gte: expect.any(Date) } },
    ]);
    expect(query.orderBy).toEqual({ createdAt: 'desc' });
    expect(query.take).toBe(4);
  });
});
