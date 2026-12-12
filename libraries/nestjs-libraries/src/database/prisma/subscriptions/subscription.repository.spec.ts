import { describe, it, expect, vi } from 'vitest';
import { SubscriptionRepository } from './subscription.repository';

describe('SubscriptionRepository.recordCredit', () => {
  function build() {
    const create = vi.fn();
    const findFirst = vi.fn();
    const credits = {
      model: { credits: { create, findFirst } },
    };
    const repository = new SubscriptionRepository(
      {} as any,
      {} as any,
      {} as any,
      credits as any,
      {} as any,
      {} as any
    );
    return { repository, create, findFirst };
  }

  it('stores the job id so the (jobId, type) key can dedupe retries', async () => {
    const { repository, create } = build();
    create.mockResolvedValue({ id: 'credit-1' });

    await repository.recordCredit('org-1', 'video_export', 'job-1');

    expect(create).toHaveBeenCalledWith({
      data: {
        organizationId: 'org-1',
        credits: 1,
        type: 'video_export',
        jobId: 'job-1',
      },
    });
  });

  it('returns the existing credit instead of throwing on a duplicate job id', async () => {
    const { repository, create, findFirst } = build();
    create.mockRejectedValue(Object.assign(new Error('Unique constraint'), { code: 'P2002' }));
    findFirst.mockResolvedValue({ id: 'credit-existing' });

    await expect(
      repository.recordCredit('org-1', 'video_export', 'job-1')
    ).resolves.toEqual({ id: 'credit-existing' });

    expect(findFirst).toHaveBeenCalledWith({
      where: { jobId: 'job-1', type: 'video_export' },
    });
  });

  it('rethrows a non-duplicate insert failure so the caller can retry', async () => {
    const { repository, create } = build();
    create.mockRejectedValue(Object.assign(new Error('connection lost'), { code: 'P1001' }));

    await expect(
      repository.recordCredit('org-1', 'video_export', 'job-1')
    ).rejects.toThrow('connection lost');
  });

  it('leaves non-job credits on the plain insert path', async () => {
    const { repository, create, findFirst } = build();
    create.mockRejectedValue(Object.assign(new Error('Unique constraint'), { code: 'P2002' }));

    await expect(repository.recordCredit('org-1', 'video_export')).rejects.toThrow(
      'Unique constraint'
    );
    expect(findFirst).not.toHaveBeenCalled();
  });
});
