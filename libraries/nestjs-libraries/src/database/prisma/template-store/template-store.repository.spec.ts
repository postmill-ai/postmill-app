import { describe, expect, it, vi } from 'vitest';
import { TemplateStoreRepository } from './template-store.repository';

describe('TemplateStoreRepository active submission dedupe', () => {
  it('matches only unfinished pipeline states', async () => {
    const findFirst = vi.fn(async () => null);
    const repository = new TemplateStoreRepository(
      {} as any,
      {} as any,
      { model: { templateStoreSubmission: { findFirst } } } as any
    );

    await repository.activeSubmissionForDesign('org-1', 'design-1');
    expect(findFirst).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-1',
        designId: 'design-1',
        status: { in: ['queued', 'rendering', 'packaging', 'ready', 'uploading', 'uncertain', 'awaiting_credits'] },
      },
      orderBy: { createdAt: 'desc' },
    });
  });
});
