import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@postmill-ai/nestjs-libraries/inngest/inngest.client', () => ({
  inngest: {
    send: vi.fn(),
    createFunction: vi.fn(),
  },
}));

import { inngest } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { postImportPublishedEvent } from '@postmill-ai/nestjs-libraries/inngest/inngest.types';
import { createPostImportPublished } from './post-import-published';
import { createMockStep, captureFunctionHandler } from '../test/step.mock';

describe('createPostImportPublished', () => {
  let postActivity: { importPublishedPosts: ReturnType<typeof vi.fn> };
  let getHandler: () => any;

  beforeEach(() => {
    vi.clearAllMocks();
    postActivity = { importPublishedPosts: vi.fn().mockResolvedValue({ fetched: 1, inserted: 1, skipped: 0 }) };
    getHandler = captureFunctionHandler(vi.mocked(inngest.createFunction));
    createPostImportPublished(postActivity as any);
  });

  it('registers a bounded post/import-published handler', () => {
    expect(inngest.createFunction).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'post-import-published',
        concurrency: 2,
        triggers: [postImportPublishedEvent],
      }),
      expect.any(Function)
    );
  });

  it('imports the event integration in one durable step', async () => {
    const step = createMockStep();
    const event = { data: { integrationId: 'int-1', organizationId: 'org-1' } };

    await getHandler()({ step, event });

    expect(step.run).toHaveBeenCalledWith('import-published-posts', expect.any(Function));
    expect(postActivity.importPublishedPosts).toHaveBeenCalledWith({
      integrationId: 'int-1',
      organizationId: 'org-1',
    });
  });
});
