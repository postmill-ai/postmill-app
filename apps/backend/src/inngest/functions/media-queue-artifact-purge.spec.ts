import { describe, expect, it, vi } from 'vitest';

vi.mock('@postmill-ai/nestjs-libraries/inngest/inngest.client', () => ({
  inngest: { createFunction: vi.fn() },
}));

import { inngest } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { createMediaQueueArtifactPurge } from './media-queue-artifact-purge';
import { captureFunctionHandler, createMockStep } from '../test/step.mock';

describe('media-queue-artifact-purge', () => {
  it('runs the bounded cleanup hourly in its own tracked cron', async () => {
    const getHandler = captureFunctionHandler(vi.mocked(inngest.createFunction));
    const activity = { purgeMediaQueueArtifacts: vi.fn().mockResolvedValue(3) };
    const runRepo = {
      recordStart: vi.fn().mockResolvedValue('2026-12-22T00:00:00.000Z'),
      recordComplete: vi.fn().mockResolvedValue(undefined),
      recordFailed: vi.fn().mockResolvedValue(undefined),
    };
    createMediaQueueArtifactPurge(activity as any, runRepo as any);
    const step = createMockStep();

    await expect(getHandler()({ step })).resolves.toBe(3);
    expect(inngest.createFunction).toHaveBeenCalledWith({
      id: 'media-queue-artifact-purge',
      concurrency: 1,
      triggers: [{ cron: 'TZ=UTC 15 * * * *' }],
    }, expect.any(Function));
    expect(step.run).toHaveBeenCalledWith('purge-media-queue-artifacts', expect.any(Function));
    expect(activity.purgeMediaQueueArtifacts).toHaveBeenCalledTimes(1);
  });
});
