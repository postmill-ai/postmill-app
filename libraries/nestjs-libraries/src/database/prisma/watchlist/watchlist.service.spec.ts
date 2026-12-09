import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NotFoundException } from '@nestjs/common';
import { WatchlistService } from './watchlist.service';

const mockSafeFetch = vi.hoisted(() => vi.fn());
const integrationManager = {
  getSocialProviderName: vi.fn((provider: string) =>
    provider === 'x' ? 'X' : 'Unavailable platform'
  ),
};
vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({
  safeFetch: mockSafeFetch,
}));

describe('WatchlistService.getSeries (6.3 competitor overlay)', () => {
  let service: WatchlistService;
  let repo: any;

  beforeEach(() => {
    repo = {
      findByIdForOrg: vi.fn(),
      getMetricSeries: vi.fn(),
      recordMetric: vi.fn(),
      setLastError: vi.fn(),
      disableWithError: vi.fn(),
    };
    service = new WatchlistService(repo as any, integrationManager as any);
  });

  it('renders the seeded metric series (oldest-first, YYYY-MM-DD)', async () => {
    repo.findByIdForOrg.mockResolvedValue({
      id: 'w1', provider: 'x', handle: 'competitor', displayName: 'Rival',
    });
    repo.getMetricSeries.mockResolvedValue([
      { metric: 'followers', value: 100, capturedAt: new Date('2024-01-01T09:00:00.000Z') },
      { metric: 'followers', value: 120, capturedAt: new Date('2024-01-02T09:00:00.000Z') },
    ]);

    const result = await service.getSeries('w1', 'org1');

    expect(repo.findByIdForOrg).toHaveBeenCalledWith('w1', 'org1');
    expect(repo.getMetricSeries).toHaveBeenCalledWith('w1', 'followers');
    expect(result).toMatchObject({ id: 'w1', provider: 'x', providerName: 'X', handle: 'competitor', metric: 'followers' });
    expect(result.series).toEqual([
      { date: '2024-01-01', value: 100 },
      { date: '2024-01-02', value: 120 },
    ]);
  });

  it('returns an empty series when the account has no metrics yet', async () => {
    repo.findByIdForOrg.mockResolvedValue({ id: 'w1', provider: 'x', handle: 'c', displayName: null });
    repo.getMetricSeries.mockResolvedValue([]);

    const result = await service.getSeries('w1', 'org1');
    expect(result.series).toEqual([]);
  });

  it('404s a cross-org / missing account (org-scoped)', async () => {
    repo.findByIdForOrg.mockResolvedValue(null);
    await expect(service.getSeries('w1', 'org1')).rejects.toThrow(NotFoundException);
    expect(repo.getMetricSeries).not.toHaveBeenCalled();
  });

  it('honours a non-default metric param', async () => {
    repo.findByIdForOrg.mockResolvedValue({ id: 'w1', provider: 'x', handle: 'c', displayName: null });
    repo.getMetricSeries.mockResolvedValue([]);
    await service.getSeries('w1', 'org1', 'views');
    expect(repo.getMetricSeries).toHaveBeenCalledWith('w1', 'views');
  });
});

describe('WatchlistService.probeAndRecord public metrics', () => {
  let service: WatchlistService;
  let repo: any;

  beforeEach(() => {
    vi.clearAllMocks();
    repo = {
      recordMetric: vi.fn(),
      setLastError: vi.fn(),
      disableWithError: vi.fn(),
    };
    service = new WatchlistService(repo, integrationManager as any);
  });

  const probe = async (provider: string, body: string) => {
    mockSafeFetch.mockResolvedValue({ ok: true, text: () => Promise.resolve(body) });
    await service.probeAndRecord({
      watchedAccountId: 'w1',
      organizationId: 'org1',
      provider,
      handle: 'nasa',
      metric: 'followers',
    });
  };

  it.each([
    ['x', String.raw`{"relationship_counts\":{\"followers\":92013674}}`, 92013674],
    ['x', '{"followers_count":123}', 123],
    ['x', '{"followerCount":456}', 456],
    ['youtube', '{"subscriberCount":"789"}', 789],
    ['instagram', '<span>104M Followers</span>', 104000000],
    ['youtube', '15.1M subscribers', 15100000],
    ['x', '32.6K Followers', 32600],
    ['tiktok', '2,300,000 followers', 2300000],
  ])('records the observed %s public count %#', async (provider, body, expected) => {
    await probe(provider, body);

    expect(repo.recordMetric).toHaveBeenCalledWith({
      watchedAccountId: 'w1',
      metric: 'followers',
      value: expected,
    });
    expect(repo.setLastError).toHaveBeenCalledWith('w1', 'org1', null);
    expect(repo.disableWithError).not.toHaveBeenCalled();
  });

  it('reads followers, not following, from a real Instagram og:description', async () => {
    await probe(
      'instagram',
      '<meta property="og:description" content="104M Followers, 95 Following, 5,037 Posts - See Instagram photos and videos from NASA (&#064;nasa)" />',
    );

    expect(repo.recordMetric).toHaveBeenCalledWith({
      watchedAccountId: 'w1',
      metric: 'followers',
      value: 104000000,
    });
  });

  it('records a whole number for an abbreviated count', async () => {
    await probe('instagram', '16.1K Followers');

    expect(repo.recordMetric).toHaveBeenCalledWith({
      watchedAccountId: 'w1',
      metric: 'followers',
      value: 16100,
    });
  });

  it('does not turn a missing TikTok account into a zero-valued metric', async () => {
    await probe('tiktok', '<p>likes, followers</p>');

    expect(repo.recordMetric).not.toHaveBeenCalled();
    expect(repo.setLastError).not.toHaveBeenCalled();
    expect(repo.disableWithError).toHaveBeenCalledWith('w1', 'org1', 'No public metric found');
  });
});
