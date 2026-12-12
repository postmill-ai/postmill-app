import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@postmill-ai/nestjs-libraries/inngest/inngest.client', () => ({
  inngest: {
    createFunction: vi.fn(),
  },
}));

import { inngest } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { templateStoreSubmitEvent } from '@postmill-ai/nestjs-libraries/inngest/inngest.types';
import { createTemplateStoreSubmission } from './template-store-submission';
import { captureFunctionHandler, createMockStep } from '../test/step.mock';

describe('createTemplateStoreSubmission', () => {
  let service: { processOne: ReturnType<typeof vi.fn> };
  let getHandler: () => any;

  beforeEach(() => {
    vi.clearAllMocks();
    service = { processOne: vi.fn().mockResolvedValue(undefined) };
    getHandler = captureFunctionHandler(vi.mocked(inngest.createFunction));
    createTemplateStoreSubmission(service as any);
  });

  it('registers the required template-store/submit consumer', () => {
    expect(inngest.createFunction).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'template-store-submission',
        concurrency: { limit: 2 },
        triggers: [templateStoreSubmitEvent],
      }),
      expect.any(Function),
    );
  });

  it('advances the submitted intent without replacing its id', async () => {
    const step = createMockStep();

    await getHandler()({ step, event: { data: { submissionId: 'sub-1' } } });

    expect(step.run).toHaveBeenCalledWith('advance-submission', expect.any(Function));
    expect(service.processOne).toHaveBeenCalledWith('sub-1');
  });
});
