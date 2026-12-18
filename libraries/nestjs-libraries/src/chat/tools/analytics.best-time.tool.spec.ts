import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AnalyticsBestTimeTool } from './analytics.best-time.tool';
import {
  executeTool,
  makeOrganization,
  makeUser,
} from './__tests__/tool-test.harness';

describe('AnalyticsBestTimeTool', () => {
  let analyticsService: { getBestTimeData: ReturnType<typeof vi.fn> };
  let tool: AnalyticsBestTimeTool;

  beforeEach(() => {
    analyticsService = {
      getBestTimeData: vi.fn().mockResolvedValue({
        heatmap: [],
        tz: 'UTC',
        bestSlots: [
          { day: 1, hour: 9, avgEngagement: 120, postCount: 4 },
          { day: 3, hour: 18, avgEngagement: 95, postCount: 2 },
        ],
      }),
    };
    tool = new AnalyticsBestTimeTool(analyticsService as any);
  });

  it('returns structured best time slots with the default timezone', async () => {
    const res = await executeTool(tool, {
      inputData: {},
      organization: makeOrganization(),
      user: makeUser(),
      access: { mode: 'user' },
    });

    expect(analyticsService.getBestTimeData).toHaveBeenCalledWith(
      'org-test-1',
      undefined,
      'UTC',
    );
    expect(res.bestSlots).toEqual([
      {
        day: 1,
        hour: 9,
        avgEngagement: 120,
        tz: 'UTC',
        sampleSize: 4,
      },
      {
        day: 3,
        hour: 18,
        avgEngagement: 95,
        tz: 'UTC',
        sampleSize: 2,
      },
    ]);
  });

  it('passes integrationIds and an explicit timezone when provided', async () => {
    await executeTool(tool, {
      inputData: { integrationIds: ['int-1'], tz: 'Asia/Shanghai' },
      organization: makeOrganization(),
      user: makeUser(),
      access: { mode: 'user' },
    });

    expect(analyticsService.getBestTimeData).toHaveBeenCalledWith(
      'org-test-1',
      ['int-1'],
      'Asia/Shanghai',
    );
  });

  it('normalizes an invalid timezone to UTC', async () => {
    await executeTool(tool, {
      inputData: { tz: 'not-a-timezone' },
      organization: makeOrganization(),
      user: makeUser(),
      access: { mode: 'user' },
    });

    expect(analyticsService.getBestTimeData).toHaveBeenCalledWith(
      'org-test-1',
      undefined,
      'UTC',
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
