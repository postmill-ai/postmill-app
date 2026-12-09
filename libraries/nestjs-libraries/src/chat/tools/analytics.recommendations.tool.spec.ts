import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AnalyticsRecommendationsTool } from './analytics.recommendations.tool';
import {
  executeTool,
  makeOrganization,
  makeUser,
} from './__tests__/tool-test.harness';

describe('AnalyticsRecommendationsTool', () => {
  let analyticsService: { getRecommendations: ReturnType<typeof vi.fn> };
  let tool: AnalyticsRecommendationsTool;

  beforeEach(() => {
    analyticsService = {
      getRecommendations: vi.fn().mockResolvedValue({
        recommendations: [
          {
            type: 'best_time',
            title: 'Best time to post',
            description: 'Highest engagement window.',
            action: 'Schedule a post',
            link: '/posts',
            priority: 1,
            bestTime: {
              day: 1,
              hour: 9,
              tz: 'UTC',
              sampleSize: 4,
            },
          },
        ],
      }),
    };
    tool = new AnalyticsRecommendationsTool(analyticsService as any);
  });

  it('returns recommendations for the org', async () => {
    const res = await executeTool(tool, {
      inputData: {},
      organization: makeOrganization(),
      user: makeUser(),
      access: { mode: 'user' },
    });

    expect(analyticsService.getRecommendations).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'org-test-1' }),
      'UTC',
    );
    expect(res.recommendations).toHaveLength(1);
    expect(res.recommendations[0].type).toBe('best_time');
  });

  it('passes an explicit timezone', async () => {
    await executeTool(tool, {
      inputData: { tz: 'Asia/Shanghai' },
      organization: makeOrganization(),
      user: makeUser(),
      access: { mode: 'user' },
    });

    expect(analyticsService.getRecommendations).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'org-test-1' }),
      'Asia/Shanghai',
    );
  });

  it('requires read access', async () => {
    await expect(
      executeTool(tool, {
        inputData: {},
        organization: makeOrganization(),
        user: makeUser(),
        access: { mode: 'mcp', scopes: ['mcp:posts:write'] },
      })
    ).rejects.toThrow('mcp:read scope required');
  });
});
