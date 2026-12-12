import { describe, expect, it, vi } from 'vitest';
import { AnalyticsService } from './analytics.service';

describe('AnalyticsService.getFollowerGrowth', () => {
  it('loads in-window levels and pre-window baselines for follower growth', async () => {
    const from = new Date('2026-01-01T00:00:00.000Z');
    const to = new Date('2026-01-31T23:59:59.999Z');
    const analyticsRepository = {
      getSnapshotsByMetric: vi.fn().mockResolvedValue([
        {
          integrationId: 'i1',
          metric: 'followers',
          value: 110,
          date: new Date('2026-01-05T00:00:00.000Z'),
        },
        {
          integrationId: 'i1',
          metric: 'followers',
          value: 150,
          date: new Date('2026-01-10T00:00:00.000Z'),
        },
      ]),
      getLatestSnapshotsBeforeByMetric: vi.fn().mockResolvedValue([]),
    };
    const service = Object.create(AnalyticsService.prototype) as AnalyticsService;
    Object.assign(service, { analyticsRepository });

    await expect(
      service.getFollowerGrowth('org1', ['i1'], from, to),
    ).resolves.toBe(40);
    expect(analyticsRepository.getSnapshotsByMetric).toHaveBeenCalledWith(
      'org1',
      ['i1'],
      'followers',
      from,
      to,
    );
    expect(analyticsRepository.getLatestSnapshotsBeforeByMetric).toHaveBeenCalledWith(
      'org1',
      ['i1'],
      'followers',
      from,
    );
  });

  it('does not query without campaign channels', async () => {
    const service = Object.create(AnalyticsService.prototype) as AnalyticsService;
    const analyticsRepository = {
      getSnapshotsByMetric: vi.fn(),
      getLatestSnapshotsBeforeByMetric: vi.fn(),
    };
    Object.assign(service, { analyticsRepository });

    await expect(
      service.getFollowerGrowth('org1', [], new Date(), new Date()),
    ).resolves.toBe(0);
    expect(analyticsRepository.getSnapshotsByMetric).not.toHaveBeenCalled();
  });
});
