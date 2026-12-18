import { describe, it, expect, vi } from 'vitest';
import dayjs from 'dayjs';
import { AnalyticsLiveFallbackService } from './analytics-live-fallback';
import { aggregateSnapshots } from './analytics-aggregation';

// convertLiveToSnapshots is a pure transform (no injected deps used), so a
// bare-constructed instance is enough to exercise the R4.1 hardening.
const svc = new AnalyticsLiveFallbackService(
  null as any,
  null as any,
  null as any
);

describe('convertLiveToSnapshots (R4.1)', () => {
  const from = new Date('2026-01-01T00:00:00.000Z');
  const to = new Date('2026-02-01T00:00:00.000Z');

  it('skips items without a usable label instead of throwing (label: undefined)', () => {
    const providerData = {
      int1: [
        { label: undefined, data: [{ date: '2026-01-15', total: 99 }] },
        { label: 'Likes', data: [{ date: '2026-01-15', total: 5 }] },
      ],
    } as any;

    let rows: any[] = [];
    expect(() => {
      rows = svc.convertLiveToSnapshots(
        providerData,
        'org-1',
        { int1: 'instagram' },
        from,
        to
      );
    }).not.toThrow();

    // only the valid item produced a row
    expect(rows).toHaveLength(1);
    expect(rows[0].metric).toBe('likes');
    expect(rows[0].value).toBe(5);
  });

  it('normalizes a timestamped datapoint onto the UTC midnight date', () => {
    const providerData = {
      int1: [
        {
          label: 'Likes',
          data: [{ date: '2026-01-15T13:45:12.000Z', total: 7 }],
        },
      ],
    } as any;

    const rows = svc.convertLiveToSnapshots(
      providerData,
      'org-1',
      { int1: 'instagram' },
      from,
      to
    );

    expect(rows).toHaveLength(1);
    expect(rows[0].date).toEqual(new Date('2026-01-15T00:00:00.000Z'));
  });

  it('parses a date-only datapoint as the provider date in UTC', () => {
    const providerData = {
      int1: [
        {
          label: 'Likes',
          data: [{ date: '2026-01-15', total: 7 }],
        },
      ],
    } as any;

    const rows = svc.convertLiveToSnapshots(
      providerData,
      'org-1',
      { int1: 'instagram' },
      from,
      to
    );

    expect(rows).toHaveLength(1);
    expect(rows[0].date).toEqual(new Date('2026-01-15T00:00:00.000Z'));
  });

  it('keeps every day of a local-midnight window, including the first (west of UTC)', () => {
    // Callers pass `from`/`to` as local start/end of day. West of UTC the first
    // day starts at e.g. 08:00Z, so an instant compare against UTC-midnight rows
    // would silently drop that day.
    const localFrom = dayjs('2026-01-01').startOf('day').toDate();
    const localTo = dayjs('2026-01-03').endOf('day').toDate();
    const providerData = {
      int1: [
        {
          label: 'Likes',
          data: [
            { date: '2026-01-01', total: 1 },
            { date: '2026-01-02', total: 2 },
            { date: '2026-01-03', total: 3 },
          ],
        },
      ],
    } as any;

    const rows = svc.convertLiveToSnapshots(
      providerData,
      'org-1',
      { int1: 'instagram' },
      localFrom,
      localTo
    );

    expect(rows.map((row) => row.date.toISOString())).toEqual([
      '2026-01-01T00:00:00.000Z',
      '2026-01-02T00:00:00.000Z',
      '2026-01-03T00:00:00.000Z',
    ]);
  });
});

describe('tryLiveFallback', () => {
  const from = new Date('2026-01-01T00:00:00.000Z');
  const to = new Date('2026-01-03T23:59:59.999Z');
  const org = { id: 'org-1' } as any;
  const dbIntegrations = [
    { id: 'i1', providerIdentifier: 'instagram' },
    { id: 'i2', providerIdentifier: 'tiktok' },
  ];
  const persisted = [
    {
      integrationId: 'i1',
      metric: 'likes',
      value: 4,
      date: new Date('2026-01-02T00:00:00.000Z'),
    },
    {
      integrationId: 'i1',
      metric: 'likes',
      value: 6,
      date: new Date('2026-01-03T00:00:00.000Z'),
    },
    {
      integrationId: 'i2',
      metric: 'likes',
      value: 8,
      date: new Date('2026-01-02T00:00:00.000Z'),
    },
  ];

  const build = (checkAnalytics: ReturnType<typeof vi.fn>) =>
    new AnalyticsLiveFallbackService(
      null as any,
      {
        getSocialIntegrationUnchecked: vi.fn(() => ({ analytics: vi.fn() })),
      } as any,
      { checkAnalytics } as any
    );

  it('overlays live rows per integration and retains failed-channel snapshots', async () => {
    const checkAnalytics = vi.fn(async (_org: any, integrationId: string) => {
      if (integrationId === 'i2') throw new Error('provider unavailable');
      return [
        {
          label: 'Likes',
          data: [{ date: '2026-01-02T13:45:12.000Z', total: 10 }],
        },
      ];
    });
    const service = build(checkAnalytics);

    const result = await service.tryLiveFallback(
      persisted,
      org,
      ['i1', 'i2'],
      dbIntegrations,
      from,
      to
    );

    expect(result.fallbackIntegrationIds).toEqual(['i1', 'i2']);
    expect(result.failedIntegrationIds).toEqual(['i2']);
    expect(result.snapshots).toHaveLength(3);
    expect(result.snapshots).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ integrationId: 'i1', value: 10 }),
        expect.objectContaining({ integrationId: 'i1', value: 6 }),
        expect.objectContaining({ integrationId: 'i2', value: 8 }),
      ])
    );
    expect(result.snapshots).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ integrationId: 'i1', value: 4 }),
      ])
    );
  });

  it('keeps persisted rows when a successful provider response is empty', async () => {
    const service = build(vi.fn().mockResolvedValue([]));

    const result = await service.tryLiveFallback(
      persisted,
      org,
      ['i1'],
      dbIntegrations,
      from,
      to
    );

    expect(result.snapshots).toEqual(persisted);
    expect(result.fallbackIntegrationIds).toEqual(['i1']);
    expect(result.failedIntegrationIds).toEqual([]);
  });

  it('keeps the latest stock metric after live rows replace persisted dates', async () => {
    const checkAnalytics = vi.fn().mockResolvedValue([
      {
        label: 'Followers',
        data: [
          { date: '2026-01-01', total: 100 },
          { date: '2026-01-02', total: 200 },
          { date: '2026-01-03', total: 300 },
        ],
      },
    ]);
    const service = build(checkAnalytics);
    const persistedFollowers = [
      {
        integrationId: 'i1',
        metric: 'followers',
        value: 250,
        date: new Date('2026-01-03T00:00:00.000Z'),
      },
    ];

    const result = await service.tryLiveFallback(
      persistedFollowers,
      org,
      ['i1'],
      dbIntegrations,
      from,
      to
    );

    expect(result.snapshots.map((row) => row.date.toISOString().slice(0, 10))).toEqual([
      '2026-01-01',
      '2026-01-02',
      '2026-01-03',
    ]);
    expect(aggregateSnapshots(result.snapshots, 'followers')).toBe(300);
  });

  it('keeps provider fan-out capped at five', async () => {
    let active = 0;
    let maximumActive = 0;
    const checkAnalytics = vi.fn(async () => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return [];
    });
    const service = build(checkAnalytics);
    const integrationIds = Array.from({ length: 12 }, (_, index) => `i${index + 1}`);

    await service.fetchLiveFallback(org, integrationIds, from, to);

    expect(maximumActive).toBe(5);
    expect(checkAnalytics).toHaveBeenCalledTimes(12);
  });

  it('reports malformed provider data as a failure instead of empty success', async () => {
    const service = build(vi.fn().mockResolvedValue({ invalid: true }));

    const result = await service.fetchLiveFallback(org, ['i1'], from, to);

    expect(result).toEqual({
      providerData: {},
      failedIntegrationIds: ['i1'],
    });
  });

  it('bounds the live window for providers that declare a max analytics window', async () => {
    const checkAnalytics = vi.fn().mockResolvedValue([]);
    const service = new AnalyticsLiveFallbackService(
      null as any,
      {
        getSocialIntegrationUnchecked: vi.fn(() => ({
          analytics: vi.fn(),
          analyticsMaxWindowDays: 30,
        })),
      } as any,
      { checkAnalytics } as any
    );
    const wideFrom = new Date('2025-01-01T00:00:00.000Z');
    const wideTo = new Date('2026-01-01T00:00:00.000Z');

    await service.fetchLiveFallback(org, ['i1'], wideFrom, wideTo, [
      { id: 'i1', providerIdentifier: 'instagram' },
    ]);

    expect(checkAnalytics).toHaveBeenCalledWith(org, 'i1', '30');
  });
});
