import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@postmill-ai/nestjs-libraries/inngest/inngest.client', () => ({
  inngest: {
    send: vi.fn(),
    createFunction: vi.fn(),
  },
}));

import { inngest } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { analyticsBackfillEvent } from '@postmill-ai/nestjs-libraries/inngest/inngest.types';
import { createAnalyticsBackfill } from './analytics-backfill';
import { createMockStep, captureFunctionHandler } from '../test/step.mock';

describe('createAnalyticsBackfill', () => {
  let analyticsActivity: {
    backfillIntegration: ReturnType<typeof vi.fn>;
  };
  let getHandler: () => any;

  beforeEach(() => {
    vi.clearAllMocks();

    analyticsActivity = {
      backfillIntegration: vi.fn().mockResolvedValue(undefined),
    };

    getHandler = captureFunctionHandler(vi.mocked(inngest.createFunction));
    createAnalyticsBackfill(analyticsActivity as any);
  });

  it('registers an analytics/backfill event handler with a concurrency cap', () => {
    expect(inngest.createFunction).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'analytics-backfill',
        concurrency: 10,
        triggers: [analyticsBackfillEvent],
      }),
      expect.any(Function)
    );
  });

  it('calls step.run to backfill the given integration', async () => {
    const step = createMockStep();
    const event = { data: { integrationId: 'int-1', organizationId: 'org-1' } };

    await getHandler()({ step, event });

    expect(step.run).toHaveBeenCalledWith('backfill', expect.any(Function));
    expect(analyticsActivity.backfillIntegration).toHaveBeenCalledWith({
      integrationId: 'int-1',
      organizationId: 'org-1',
    });
  });

  it('runs each bounded window as its own durable step', async () => {
    analyticsActivity.backfillIntegration
      .mockResolvedValueOnce({ nextOffsetDays: 30 })
      .mockResolvedValueOnce({ nextOffsetDays: 60 })
      .mockResolvedValueOnce(undefined);
    const step = createMockStep();
    const event = { data: { integrationId: 'int-1', organizationId: 'org-1' } };

    await getHandler()({ step, event });

    expect(step.run.mock.calls.map(([name]) => name)).toEqual([
      'backfill',
      'backfill-30',
      'backfill-60',
    ]);
    expect(analyticsActivity.backfillIntegration).toHaveBeenNthCalledWith(2, {
      integrationId: 'int-1',
      organizationId: 'org-1',
      offsetDays: 30,
    });
    expect(analyticsActivity.backfillIntegration).toHaveBeenNthCalledWith(3, {
      integrationId: 'int-1',
      organizationId: 'org-1',
      offsetDays: 60,
    });
  });

  it('fails the batch step instead of advancing when a window rejects', async () => {
    analyticsActivity.backfillIntegration.mockRejectedValueOnce(
      new Error('Backfill API error')
    );
    const step = createMockStep();
    const event = { data: { integrationId: 'int-1', organizationId: 'org-1' } };

    await expect(getHandler()({ step, event })).rejects.toThrow(
      'Backfill API error'
    );

    expect(step.run.mock.calls.map(([name]) => name)).toEqual(['backfill']);
    expect(analyticsActivity.backfillIntegration).toHaveBeenCalledTimes(1);
  });
});
