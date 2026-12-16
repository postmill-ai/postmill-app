import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ServiceUnavailableException, HttpException, HttpStatus } from '@nestjs/common';
import { DashboardBriefService } from './dashboard-brief.service';
import type { DashboardBriefAccess } from './dashboard-brief.service';

const mockAiModelProvider = {
  resolveConfigForScope: vi.fn(),
  generateText: vi.fn(),
};

const mockBudgetService = {
  checkBudget: vi.fn(),
};

const mockDashboardService = {
  getAttention: vi.fn(),
  getSchedule: vi.fn(),
};

const mockAnalyticsService = {
  getOverview: vi.fn(),
};

const mockPostsService = {
  getTopPosts: vi.fn(),
};

const mockRedisService = {
  get: vi.fn(),
  set: vi.fn(),
};

describe('DashboardBriefService', () => {
  let service: DashboardBriefService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new DashboardBriefService(
      mockAiModelProvider as any,
      mockBudgetService as any,
      mockDashboardService as any,
      mockAnalyticsService as any,
      mockPostsService as any,
      mockRedisService as any
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const mockOrg = { id: 'org-1', timezone: 'UTC' } as any;
  const mockUser = { id: 'user-1' } as any;
  const fullAccess = { permittedKinds: [], canReadPosts: true };

  it('returns cached false when no cache entry exists', async () => {
    mockRedisService.get.mockResolvedValue(null);

    const result = await service.getCachedBrief(mockOrg, mockUser, fullAccess);

    expect(result).toEqual({ cached: false });
  });

  it('returns parsed cached brief when present', async () => {
    const cached = { brief: 'already here', generatedAt: '2026-01-01T00:00:00Z' };
    mockRedisService.get.mockResolvedValue(JSON.stringify(cached));

    const result = await service.getCachedBrief(mockOrg, mockUser, fullAccess);

    expect(result).toEqual(cached);
  });

  it('throws 503 when AI provider is not configured', async () => {
    mockBudgetService.checkBudget.mockResolvedValue({ allowed: true });
    mockAiModelProvider.resolveConfigForScope.mockResolvedValue(null);

    await expect(service.generateBrief(mockOrg, mockUser, fullAccess)).rejects.toThrow(
      ServiceUnavailableException
    );
  });

  it('throws 429 when AI budget is exceeded', async () => {
    mockBudgetService.checkBudget.mockResolvedValue({ allowed: false, reason: 'Over budget' });

    await expect(service.generateBrief(mockOrg, mockUser, fullAccess)).rejects.toSatisfy(
      (err: HttpException) =>
        err instanceof HttpException &&
        err.getStatus() === HttpStatus.TOO_MANY_REQUESTS &&
        err.message === 'Over budget'
    );
  });

  it('generates, caches, and returns a brief on success', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-31T12:00:00Z'));
    mockBudgetService.checkBudget.mockResolvedValue({ allowed: true });
    mockAiModelProvider.resolveConfigForScope.mockResolvedValue({ providerId: 'openai' });
    mockRedisService.get.mockResolvedValue(null);
    mockDashboardService.getAttention.mockResolvedValue({ items: [] });
    mockAnalyticsService.getOverview.mockResolvedValue({
      kpis: [{ metric: 'impressions', label: 'Impressions', total: 1000 }],
      byChannel: [{ name: 'X', identifier: 'x' }],
    });
    mockPostsService.getTopPosts.mockResolvedValue([
      { id: 'p1', content: 'Hello', engagement: 10, integration: { name: 'X' } },
    ]);
    mockDashboardService.getSchedule.mockResolvedValue({ days: [{ date: '2026-01-01', count: 1 }], gaps: [] });
    mockAiModelProvider.generateText.mockResolvedValue('Your day looks clear.');
    mockRedisService.set.mockResolvedValue(undefined);

    const result = await service.generateBrief(mockOrg, mockUser, fullAccess);

    expect(result.brief).toBe('Your day looks clear.');
    expect(result.generatedAt).toBeTruthy();
    expect(mockAnalyticsService.getOverview).toHaveBeenCalledWith(
      mockOrg, '2026-01-25', '2026-01-31', [], false,
    );
    expect(mockAiModelProvider.generateText).toHaveBeenCalledWith(
      'utility',
      expect.stringContaining('Daily operations context'),
      expect.objectContaining({ orgId: 'org-1', system: expect.any(String) })
    );
    expect(mockRedisService.set).toHaveBeenCalledWith(
      expect.stringContaining('dashboard:brief:org-1:'),
      expect.any(String),
      expect.any(Number)
    );
  });

  it('isolates admin cache entries and context from a restricted member', async () => {
    const cache = new Map<string, string>();
    const adminAccess: DashboardBriefAccess = {
      permittedKinds: ['budget', 'unread-comments', 'failed-posts', 'schedule-gaps'],
      canReadPosts: true,
    };
    const memberAccess: DashboardBriefAccess = { permittedKinds: [], canReadPosts: false };
    const member = { id: 'member-1' } as any;

    mockRedisService.get.mockImplementation((key) => Promise.resolve(cache.get(key) || null));
    mockRedisService.set.mockImplementation((key, value) => {
      cache.set(key, value);
      return Promise.resolve(undefined);
    });
    mockBudgetService.checkBudget.mockResolvedValue({ allowed: true });
    mockAiModelProvider.resolveConfigForScope.mockResolvedValue({ providerId: 'openai' });
    mockDashboardService.getAttention.mockImplementation((_orgId, _userId, kinds) =>
      Promise.resolve({
        items: kinds.map((kind) => ({
          kind,
          severity: 'warning',
          title: `ADMIN_ONLY_${kind}`,
          count: 1,
        })),
      })
    );
    mockAnalyticsService.getOverview.mockResolvedValue({ kpis: [], byChannel: [] });
    mockPostsService.getTopPosts.mockResolvedValue([
      { id: 'p1', content: 'ADMIN_ONLY_POST', engagement: 10, integration: { name: 'X' } },
    ]);
    mockDashboardService.getSchedule.mockResolvedValue({
      days: [{ date: 'ADMIN_ONLY_SCHEDULE', count: 1 }],
      gaps: [],
    });
    mockAiModelProvider.generateText.mockImplementation((_scope, prompt) =>
      Promise.resolve(prompt.includes('ADMIN_ONLY') ? 'Admin brief' : 'Member brief')
    );

    await service.generateBrief(mockOrg, mockUser, adminAccess, {
      postsThisCycle: 10,
      postsLimit: 100,
    } as any);

    await expect(service.getCachedBrief(mockOrg, member, memberAccess)).resolves.toEqual({
      cached: false,
    });

    await service.generateBrief(mockOrg, member, memberAccess);

    expect(cache.size).toBe(2);
    expect(mockPostsService.getTopPosts).toHaveBeenCalledTimes(1);
    expect(mockDashboardService.getSchedule).toHaveBeenCalledTimes(1);
    expect(mockAiModelProvider.generateText).toHaveBeenCalledTimes(2);
    const adminPrompt = mockAiModelProvider.generateText.mock.calls[0][1];
    expect(adminPrompt).toContain('ADMIN_ONLY_budget');
    expect(adminPrompt).toContain('ADMIN_ONLY_unread-comments');
    expect(adminPrompt).toContain('ADMIN_ONLY_POST');
    expect(adminPrompt).toContain('ADMIN_ONLY_SCHEDULE');
    const memberPrompt = mockAiModelProvider.generateText.mock.calls[1][1];
    const memberContext = JSON.parse(memberPrompt.replace('Daily operations context:\n', ''));
    expect(memberContext.attention.topItems).toEqual([]);
    expect(memberContext.topPosts).toEqual([]);
    expect(memberContext.next7d).toEqual({ days: [], gaps: [] });
    expect(memberPrompt).not.toContain('ADMIN_ONLY');
  });

  it('uses the configured timezone for the window, attention, and cache key', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // 16:00 in UTC is already 2026-12-11 in Auckland.
    vi.setSystemTime(new Date('2026-12-10T16:00:00.000Z'));
    try {
      mockBudgetService.checkBudget.mockResolvedValue({ allowed: true });
      mockAiModelProvider.resolveConfigForScope.mockResolvedValue({ providerId: 'openai' });
      mockRedisService.get.mockResolvedValue(null);
      mockDashboardService.getAttention.mockResolvedValue({ items: [] });
      mockAnalyticsService.getOverview.mockResolvedValue({ kpis: [], byChannel: [] });
      mockPostsService.getTopPosts.mockResolvedValue([]);
      mockDashboardService.getSchedule.mockResolvedValue({ days: [], gaps: [] });
      mockAiModelProvider.generateText.mockResolvedValue('brief text');
      mockRedisService.set.mockResolvedValue(undefined);

      await service.generateBrief(
        mockOrg,
        mockUser,
        fullAccess,
        undefined,
        'Pacific/Auckland'
      );

      expect(mockAnalyticsService.getOverview).toHaveBeenCalledWith(
        mockOrg,
        '2026-12-05',
        '2026-12-11',
        [],
        false
      );
      expect(mockDashboardService.getAttention).toHaveBeenCalledWith(
        'org-1',
        'user-1',
        [],
        undefined,
        'Pacific/Auckland'
      );
      expect(mockRedisService.set).toHaveBeenCalledWith(
        expect.stringMatching(/^dashboard:brief:org-1:2026-12-11:[0-9a-f]{64}$/),
        expect.any(String),
        expect.any(Number)
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('shares one cache key for different spellings of the same zone', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-10T16:00:00.000Z'));
    try {
      mockBudgetService.checkBudget.mockResolvedValue({ allowed: true });
      mockAiModelProvider.resolveConfigForScope.mockResolvedValue({ providerId: 'openai' });
      mockRedisService.get.mockResolvedValue(null);
      mockDashboardService.getAttention.mockResolvedValue({ items: [] });
      mockAnalyticsService.getOverview.mockResolvedValue({ kpis: [], byChannel: [] });
      mockPostsService.getTopPosts.mockResolvedValue([]);
      mockDashboardService.getSchedule.mockResolvedValue({ days: [], gaps: [] });
      mockAiModelProvider.generateText.mockResolvedValue('brief text');
      mockRedisService.set.mockResolvedValue(undefined);

      await service.generateBrief(
        mockOrg,
        mockUser,
        fullAccess,
        undefined,
        'Pacific/Auckland'
      );
      await service.generateBrief(
        mockOrg,
        mockUser,
        fullAccess,
        undefined,
        'PACIFIC/auckland'
      );

      const keys = new Set(mockRedisService.set.mock.calls.map((call) => call[0]));
      expect(keys.size).toBe(1);
      const [key] = [...keys];
      expect(key).toMatch(/^dashboard:brief:org-1:2026-12-11:[0-9a-f]{64}$/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores an invalid configured timezone instead of throwing', async () => {
    mockBudgetService.checkBudget.mockResolvedValue({ allowed: true });
    mockAiModelProvider.resolveConfigForScope.mockResolvedValue({ providerId: 'openai' });
    mockRedisService.get.mockResolvedValue(null);
    mockDashboardService.getAttention.mockResolvedValue({ items: [] });
    mockAnalyticsService.getOverview.mockResolvedValue({ kpis: [], byChannel: [] });
    mockPostsService.getTopPosts.mockResolvedValue([]);
    mockDashboardService.getSchedule.mockResolvedValue({ days: [], gaps: [] });
    mockAiModelProvider.generateText.mockResolvedValue('brief text');
    mockRedisService.set.mockResolvedValue(undefined);

    await expect(
      service.generateBrief(mockOrg, mockUser, fullAccess, undefined, 'Not/AZone')
    ).resolves.toMatchObject({ brief: 'brief text' });

    expect(mockDashboardService.getAttention).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      [],
      undefined,
      'UTC'
    );
  });

  it('single-flights concurrent generate requests so only one LLM call is made', async () => {
    mockBudgetService.checkBudget.mockResolvedValue({ allowed: true });
    mockAiModelProvider.resolveConfigForScope.mockResolvedValue({ providerId: 'openai' });
    mockRedisService.get.mockResolvedValue(null);
    mockDashboardService.getAttention.mockResolvedValue({ items: [] });
    mockAnalyticsService.getOverview.mockResolvedValue({ kpis: [], byChannel: [] });
    mockPostsService.getTopPosts.mockResolvedValue([]);
    mockDashboardService.getSchedule.mockResolvedValue({ days: [], gaps: [] });
    mockAiModelProvider.generateText.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve('brief text'), 10))
    );
    mockRedisService.set.mockResolvedValue(undefined);

    const [a, b] = await Promise.all([
      service.generateBrief(mockOrg, mockUser, fullAccess),
      service.generateBrief(mockOrg, mockUser, fullAccess),
    ]);

    expect(a.brief).toBe('brief text');
    expect(b.brief).toBe('brief text');
    expect(mockAiModelProvider.generateText).toHaveBeenCalledTimes(1);
  });
});
