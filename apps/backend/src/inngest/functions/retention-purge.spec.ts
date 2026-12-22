import { describe, expect, it, vi } from 'vitest';

vi.mock('@postmill-ai/nestjs-libraries/inngest/inngest.client', () => ({
  inngest: { createFunction: vi.fn() },
}));

import { inngest } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { createRetentionPurge } from './retention-purge';
import { captureFunctionHandler, createMockStep } from '../test/step.mock';

describe('retention-purge', () => {
  it('runs only the general retention work', async () => {
    const getHandler = captureFunctionHandler(vi.mocked(inngest.createFunction));
    const activity = {
      runRetention: vi.fn().mockResolvedValue({ errors: 2 }),
      purgeMediaQueueArtifacts: vi.fn().mockResolvedValue(3),
    };
    const runRepo = {
      recordStart: vi.fn().mockResolvedValue('2026-12-22T00:00:00.000Z'),
      recordComplete: vi.fn().mockResolvedValue(undefined),
      recordFailed: vi.fn().mockResolvedValue(undefined),
    };
    createRetentionPurge(activity as any, runRepo as any);
    const step = createMockStep();

    await expect(getHandler()({ step })).resolves.toEqual({ errors: 2 });
    expect(step.run).toHaveBeenCalledWith('run-retention', expect.any(Function));
    expect(step.run).not.toHaveBeenCalledWith('purge-media-queue-artifacts', expect.any(Function));
    expect(activity.purgeMediaQueueArtifacts).not.toHaveBeenCalled();
  });
});
