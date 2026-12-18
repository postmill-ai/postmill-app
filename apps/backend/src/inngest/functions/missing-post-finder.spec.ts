import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@postmill-ai/nestjs-libraries/inngest/inngest.client', () => ({
  inngest: {
    send: vi.fn(),
    createFunction: vi.fn(),
  },
}));

import { inngest } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { STALE_PUBLISHING_BATCH_SIZE } from '@postmill-ai/nestjs-libraries/database/prisma/posts/posts.repository';
import {
  createMissingPostFinder,
  STALE_PUBLISHING_NOTIFY_CONCURRENCY,
} from './missing-post-finder';
import { createMockStep, captureFunctionHandler } from '../test/step.mock';

describe('createMissingPostFinder', () => {
  let postActivity: {
    recoverStalePublishing: ReturnType<typeof vi.fn>;
    notifyStalePublishing: ReturnType<typeof vi.fn>;
    searchForMissingThreeHoursPosts: ReturnType<typeof vi.fn>;
  };
  let runRepo: any;
  let getHandler: () => any;

  beforeEach(() => {
    vi.clearAllMocks();

    postActivity = {
      recoverStalePublishing: vi.fn().mockResolvedValue([]),
      notifyStalePublishing: vi.fn().mockResolvedValue(undefined),
      searchForMissingThreeHoursPosts: vi.fn().mockResolvedValue(undefined),
    };
    runRepo = {
      recordStart: vi.fn().mockResolvedValue('2020-01-01T00:00:00.000Z'),
      recordComplete: vi.fn().mockResolvedValue(undefined),
      recordFailed: vi.fn().mockResolvedValue(undefined),
      getAllLatest: vi.fn().mockResolvedValue([]),
    };

    getHandler = captureFunctionHandler(vi.mocked(inngest.createFunction));
    createMissingPostFinder(postActivity as any, runRepo as any);
  });

  it('registers an hourly UTC cron handler with concurrency 1', () => {
    expect(inngest.createFunction).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'missing-post-finder',
        concurrency: 1,
        triggers: [{ cron: 'TZ=UTC 0 * * * *' }],
      }),
      expect.any(Function)
    );
  });

  it('calls step.run to search for missing posts', async () => {
    const step = createMockStep();

    await getHandler()({ step });

    expect(step.run).toHaveBeenCalledWith('recover-stale-publishing', expect.any(Function));
    expect(step.run).toHaveBeenCalledWith('find-missing', expect.any(Function));
    expect(postActivity.recoverStalePublishing).toHaveBeenCalled();
    expect(postActivity.notifyStalePublishing).not.toHaveBeenCalled();
    expect(postActivity.searchForMissingThreeHoursPosts).toHaveBeenCalled();
    expect(runRepo.recordStart).toHaveBeenCalledWith('missing-post-finder');
    expect(runRepo.recordComplete).toHaveBeenCalled();
  });

  it('retries the flagged-row cancel/notice step from memoized IDs after a send failure (KAN-2371)', async () => {
    const row = {
      id: 'post-a',
      organizationId: 'org-1',
      integrationName: 'X',
    };
    // Simulate the DB already having left PUBLISHING: only the first recovery
    // pass sees the row. The durable recovery step must be memoized so a retry
    // does not lose it.
    postActivity.recoverStalePublishing
      .mockResolvedValueOnce([row])
      .mockResolvedValue([]);
    let attempts = 0;
    postActivity.notifyStalePublishing.mockImplementation(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('cancel send failed');
    });

    const memo = new Map<string, any>();
    const step = {
      run: vi.fn(async (name: string, fn: () => any) => {
        if (memo.has(name)) return memo.get(name);
        const result = await fn();
        memo.set(name, result);
        return result;
      }),
      sleep: vi.fn().mockResolvedValue(undefined),
      sendEvent: vi.fn().mockResolvedValue(undefined),
      waitForEvent: vi.fn().mockResolvedValue(undefined),
    };

    await expect(getHandler()({ step })).rejects.toThrow('cancel send failed');
    expect(postActivity.notifyStalePublishing).toHaveBeenCalledTimes(1);
    expect(postActivity.notifyStalePublishing).toHaveBeenCalledWith([row]);
    expect(postActivity.searchForMissingThreeHoursPosts).not.toHaveBeenCalled();

    // Inngest replays the function: memoized recovery returns the same flagged
    // row even though a fresh recovery query now finds nothing.
    await getHandler()({ step });

    expect(postActivity.recoverStalePublishing).toHaveBeenCalledTimes(1);
    expect(postActivity.notifyStalePublishing).toHaveBeenCalledTimes(2);
    expect(postActivity.notifyStalePublishing).toHaveBeenLastCalledWith([row]);
    expect(postActivity.searchForMissingThreeHoursPosts).toHaveBeenCalledTimes(1);
    expect(runRepo.recordFailed).toHaveBeenCalledTimes(1);
    expect(runRepo.recordComplete).toHaveBeenCalledTimes(1);
  });

  it('attempts every flagged row independently when an early row fails (KAN-2410)', async () => {
    const rowA = {
      id: 'post-a',
      organizationId: 'org-1',
      integrationName: 'X',
    };
    const rowB = {
      id: 'post-b',
      organizationId: 'org-2',
      integrationName: 'Bluesky',
    };
    postActivity.recoverStalePublishing.mockResolvedValueOnce([rowA, rowB]);

    let failRowA = true;
    const notified: string[] = [];
    postActivity.notifyStalePublishing.mockImplementation(
      async ([row]: any[]) => {
        notified.push(row.id);
        if (row.id === 'post-a' && failRowA) {
          failRowA = false;
          throw new Error('cancel send failed');
        }
      }
    );

    const memo = new Map<string, any>();
    const step = {
      run: vi.fn(async (name: string, fn: () => any) => {
        if (memo.has(name)) return memo.get(name);
        const result = await fn();
        memo.set(name, result);
        return result;
      }),
      sleep: vi.fn().mockResolvedValue(undefined),
      sendEvent: vi.fn().mockResolvedValue(undefined),
      waitForEvent: vi.fn().mockResolvedValue(undefined),
    };

    await expect(getHandler()({ step })).rejects.toThrow('cancel send failed');

    // The early row failure must not skip the later row's side effects.
    expect(notified).toEqual(['post-a', 'post-b']);
    expect(postActivity.notifyStalePublishing).toHaveBeenCalledWith([rowB]);
    expect(postActivity.searchForMissingThreeHoursPosts).not.toHaveBeenCalled();

    // Replay only retries the failed row; the completed row stays memoized.
    await getHandler()({ step });

    expect(notified).toEqual(['post-a', 'post-b', 'post-a']);
    expect(postActivity.recoverStalePublishing).toHaveBeenCalledTimes(1);
    expect(postActivity.searchForMissingThreeHoursPosts).toHaveBeenCalledTimes(1);
    expect(runRepo.recordFailed).toHaveBeenCalledTimes(1);
    expect(runRepo.recordComplete).toHaveBeenCalledTimes(1);
  });

  it('bounds steps and provider work while draining a large backlog batch (KAN-2598)', async () => {
    const rows = Array.from({ length: STALE_PUBLISHING_BATCH_SIZE }, (_, i) => ({
      id: `post-${String(i).padStart(3, '0')}`,
      organizationId: `org-${i % 3}`,
      integrationName: 'X',
    }));
    postActivity.recoverStalePublishing.mockResolvedValueOnce(rows);

    let notifiedCount = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    const waiters: Array<() => void> = [];
    postActivity.notifyStalePublishing.mockImplementation(async () => {
      notifiedCount += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise<void>((resolve) => waiters.push(resolve));
      inFlight -= 1;
    });

    const step = createMockStep();
    const run = getHandler()({ step });

    // Let the pool fill, then drain it until every row in the batch ran.
    while (notifiedCount < rows.length || inFlight > 0) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      const current = waiters.splice(0);
      for (const resolve of current) resolve();
    }
    await run;

    expect(maxInFlight).toBe(STALE_PUBLISHING_NOTIFY_CONCURRENCY);
    expect(notifiedCount).toBe(STALE_PUBLISHING_BATCH_SIZE);
    const notifySteps = step.run.mock.calls.filter((call: any[]) =>
      String(call[0]).startsWith('notify-stale-publishing-')
    );
    expect(notifySteps).toHaveLength(STALE_PUBLISHING_BATCH_SIZE);
    expect(postActivity.notifyStalePublishing).toHaveBeenCalledTimes(
      STALE_PUBLISHING_BATCH_SIZE
    );
    expect(postActivity.searchForMissingThreeHoursPosts).toHaveBeenCalledTimes(1);
  });
});
