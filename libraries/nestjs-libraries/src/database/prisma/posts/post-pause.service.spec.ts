import { beforeEach, describe, expect, it, vi } from 'vitest';

const sendMock = vi.fn().mockResolvedValue(undefined);
vi.mock('@postmill-ai/nestjs-libraries/inngest/inngest.client', () => ({
  inngest: { send: (...args: any[]) => sendMock(...args) },
  isInngestEnabled: () => true,
}));

import { PostPauseService } from './post-pause.service';

const futurePost = (id: string, integrationId = 'int-1') => ({
  id,
  integrationId,
  content: `Post ${id}`,
  publishDate: new Date('2026-06-12T12:00:00.000Z'),
  state: 'QUEUE',
  pausedAt: null,
  intervalInDays: null,
  integration: {
    name: 'Main channel',
    picture: null,
    providerIdentifier: 'x',
    providerVersion: 'v1',
  },
});

const build = (overrides: Record<string, any> = {}) => {
  const organization = {
    id: 'org-1',
    name: 'Sunny Bakery',
    pausedAt: null as Date | null,
    pausedById: null as string | null,
    resumeDispatchPausedAt: null as Date | null,
    resumeDispatchPendingAt: null as Date | null,
    resumeDispatchClaimedAt: null as Date | null,
    pausedBy: {
      profile: { name: 'Joanna', lastName: 'Guzman-Lastimosa' },
    },
    ...overrides.organization,
  };
  const postsRepository = {
    getFutureQueuedPosts: vi.fn().mockResolvedValue([
      futurePost('post-1'),
      futurePost('post-2'),
    ]),
    getHeldPosts: vi.fn().mockResolvedValue([]),
    markMissedQueuedPosts: vi.fn().mockResolvedValue(1),
    getRecurringPublishedPosts: vi.fn().mockResolvedValue([]),
    markPostPaused: vi.fn().mockResolvedValue(1),
    getPublishState: vi
      .fn()
      .mockResolvedValue({ state: 'QUEUE', pausedAt: null }),
    ...overrides.postsRepository,
  };
  const postsService = {
    startWorkflow: vi.fn().mockResolvedValue(undefined),
    startRepeatWorkflow: vi.fn().mockResolvedValue(undefined),
  };
  const organizationService = {
    getPauseState: vi.fn(async () => ({ ...organization })),
    pause: vi.fn().mockResolvedValue(1),
    resume: vi.fn().mockImplementation(async (_id, pausedAt) => {
      const pendingAt = new Date();
      const dispatchPausedAt = organization.resumeDispatchPausedAt ?? pausedAt;
      organization.pausedAt = null;
      organization.pausedById = null;
      organization.resumeDispatchPausedAt = dispatchPausedAt;
      organization.resumeDispatchPendingAt = pendingAt;
      return {
        count: 1,
        pendingAt,
        pausedAt: dispatchPausedAt,
        claimedAt: organization.resumeDispatchClaimedAt,
      };
    }),
    claimResumeDispatch: vi.fn().mockImplementation(async () => {
      const claimedAt = new Date();
      organization.resumeDispatchPendingAt ??= claimedAt;
      organization.resumeDispatchClaimedAt = claimedAt;
      return claimedAt;
    }),
    completeResumeDispatch: vi.fn().mockImplementation(async () => {
      organization.resumeDispatchPausedAt = null;
      organization.resumeDispatchPendingAt = null;
      organization.resumeDispatchClaimedAt = null;
      return 1;
    }),
    releaseResumeDispatch: vi.fn().mockImplementation(async () => {
      organization.resumeDispatchClaimedAt = null;
      return 1;
    }),
    getTeam: vi.fn().mockResolvedValue({
      users: [
        { disabled: false, roleRef: { key: 'owner', isSystem: true }, user: { id: 'owner', activated: true } },
        { disabled: false, roleRef: { key: 'admin', isSystem: true }, user: { id: 'admin', activated: true } },
        { disabled: false, roleRef: { key: 'editor' }, user: { id: 'editor', activated: true } },
      ],
    }),
  };
  const auditService = { record: vi.fn().mockResolvedValue(undefined) };
  const notificationService = { notify: vi.fn().mockResolvedValue(undefined) };
  const service = new PostPauseService(
    postsRepository as any,
    postsService as any,
    organizationService as any,
    auditService as any,
    notificationService as any
  );
  return {
    service,
    organization,
    postsRepository,
    postsService,
    organizationService,
    auditService,
    notificationService,
  };
};

describe('PostPauseService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-10T12:00:00.000Z'));
  });

  it('returns live scheduled and distinct channel counts with pause actor metadata', async () => {
    const { service } = build();

    const status = await service.getStatus('org-1');

    expect(status.scheduledCount).toBe(2);
    expect(status.channelCount).toBe(1);
    expect(status.pausedByName).toBe('Joanna Guzman-Lastimosa');
  });

  it('includes recurring-only work in scheduled and channel counts', async () => {
    const recurring = [
      {
        ...futurePost('repeat-1', 'int-1'),
        state: 'PUBLISHED',
        intervalInDays: 7,
      },
      {
        ...futurePost('repeat-2', 'int-2'),
        state: 'PUBLISHED',
        intervalInDays: 30,
      },
    ];
    const { service } = build({
      postsRepository: {
        getFutureQueuedPosts: vi.fn().mockResolvedValue([]),
        getRecurringPublishedPosts: vi.fn().mockResolvedValue(recurring),
      },
    });

    const status = await service.getStatus('org-1');

    expect(status.scheduledCount).toBe(2);
    expect(status.channelCount).toBe(2);
  });

  it('exposes an unfinished resume dispatch in the pause status', async () => {
    const { service } = build({
      organization: {
        resumeDispatchPausedAt: new Date('2026-06-01T00:00:00.000Z'),
        resumeDispatchPendingAt: new Date('2026-06-10T12:00:00.000Z'),
      },
    });

    await expect(service.getStatus('org-1')).resolves.toMatchObject({
      paused: false,
      resumeDispatchPending: true,
    });
  });

  it('classifies only a positive interval as a repeat in held posts', async () => {
    const pausedAt = new Date('2026-06-01T00:00:00.000Z');
    const held = [
      { ...futurePost('held-negative'), pausedAt, intervalInDays: -3 },
      { ...futurePost('held-zero'), pausedAt, intervalInDays: 0 },
      { ...futurePost('held-repeat'), pausedAt, intervalInDays: 7 },
    ];
    const { service } = build({
      postsRepository: {
        getHeldPosts: vi.fn().mockResolvedValue(held),
      },
    });

    const status = await service.getStatus('org-1');

    expect(
      status.missedPosts.map((post) => [post.id, post.kind])
    ).toEqual([
      ['held-negative', 'post'],
      ['held-zero', 'post'],
      ['held-repeat', 'repeat'],
    ]);
  });

  it('audits a real pause and notifies only active owners and admins', async () => {
    const { service, auditService, notificationService } = build();

    await service.pause('org-1', 'editor');

    expect(auditService.record).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'org-1',
        userId: 'editor',
        action: 'pause',
        resource: 'organization',
      })
    );
    expect(notificationService.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        category: 'announcements',
        targetUserIds: ['owner', 'admin'],
      })
    );
  });

  it('does not audit or notify when pause is already active', async () => {
    const { service, organizationService, auditService, notificationService } = build();
    organizationService.pause.mockResolvedValue(0);

    await service.pause('org-1', 'editor');

    expect(auditService.record).not.toHaveBeenCalled();
    expect(notificationService.notify).not.toHaveBeenCalled();
  });

  it('holds missed posts, redispatches future work, and resumes only the next future repeat', async () => {
    const pausedAt = new Date('2026-06-01T00:00:00.000Z');
    const recurring = {
      id: 'repeat-1',
      publishDate: pausedAt,
      intervalInDays: 1,
      integration: { providerIdentifier: 'x', providerVersion: 'v1' },
    };
    const { service, postsRepository, postsService, organizationService } = build({
      organization: { pausedAt, pausedById: 'editor' },
      postsRepository: {
        getRecurringPublishedPosts: vi.fn().mockResolvedValue([recurring]),
      },
    });

    await service.resume('org-1', 'admin');

    expect(postsRepository.markMissedQueuedPosts).toHaveBeenCalledWith(
      'org-1',
      new Date('2026-06-10T12:00:00.000Z'),
      pausedAt
    );
    expect(postsService.startWorkflow).toHaveBeenCalledTimes(2);
    expect(postsService.startWorkflow).toHaveBeenCalledWith(
      'x',
      'post-1',
      'org-1',
      'QUEUE',
      'v1',
      { cancelExisting: false }
    );
    expect(postsRepository.markPostPaused).toHaveBeenCalledWith(
      'repeat-1',
      'org-1',
      pausedAt
    );
    expect(postsService.startRepeatWorkflow).toHaveBeenCalledWith(
      'x',
      'repeat-1',
      'org-1',
      '2026-06-11T00:00:00.000Z',
      'v1'
    );
    expect(organizationService.resume).toHaveBeenCalledWith('org-1', pausedAt);
    expect(sendMock).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'post/resume',
        data: { organizationId: 'org-1' },
      })
    );
  });

  it('restarts a repeat whose occurrence falls between resume and the transition commit', async () => {
    // The occurrence (12:00:00.010) is after `resumedAt` (12:00:00.000) but
    // before the pause transition commits (12:00:00.050), so its chain observed
    // the organization as still paused and stopped. The resume must recover it.
    const pausedAt = new Date('2026-06-10T12:00:00.000Z');
    const recurring = {
      id: 'repeat-window',
      publishDate: new Date('2026-06-01T12:00:00.010Z'),
      intervalInDays: 1,
      integration: { providerIdentifier: 'x', providerVersion: 'v1' },
    };
    const { service, organization, organizationService, postsService } = build({
      organization: { pausedAt },
      postsRepository: {
        getRecurringPublishedPosts: vi.fn().mockResolvedValue([recurring]),
      },
    });
    organizationService.resume.mockImplementation(async () => {
      organization.pausedAt = null;
      organization.pausedById = null;
      vi.setSystemTime(new Date('2026-06-10T12:00:00.050Z'));
      return { count: 1, pendingAt: new Date() };
    });

    await service.resume('org-1', 'admin');

    // The window occurrence is not replayed (it would double-publish when the
    // chain kept running). The series resumes at the next occurrence instead.
    expect(postsService.startRepeatWorkflow).toHaveBeenCalledWith(
      'x',
      'repeat-window',
      'org-1',
      '2026-06-11T12:00:00.010Z',
      'v1'
    );
  });

  it('resumes a published series after the transition, not at its window occurrence', async () => {
    // A series whose occurrence T lands in (resumedAt, transitionedAt] has
    // already published T (its chain did not stop). Restart it after the
    // transition commit, otherwise the replay publishes T a second time.
    const pausedAt = new Date('2026-06-10T11:00:00.000Z');
    const recurring = {
      id: 'repeat-published',
      publishDate: new Date('2026-06-10T12:00:00.010Z'),
      intervalInDays: 1,
      integration: { providerIdentifier: 'x', providerVersion: 'v1' },
    };
    const { service, organization, organizationService, postsService } = build({
      organization: { pausedAt },
      postsRepository: {
        getRecurringPublishedPosts: vi.fn().mockResolvedValue([recurring]),
      },
    });
    organizationService.resume.mockImplementation(async () => {
      organization.pausedAt = null;
      organization.pausedById = null;
      vi.setSystemTime(new Date('2026-06-10T12:00:00.050Z'));
      return { count: 1, pendingAt: new Date() };
    });

    await service.resume('org-1', 'admin');

    expect(postsService.startRepeatWorkflow).toHaveBeenCalledTimes(1);
    const scheduledAt = new Date(
      postsService.startRepeatWorkflow.mock.calls[0][3]
    );
    expect(scheduledAt.getTime()).toBeGreaterThan(
      new Date('2026-06-10T12:00:00.050Z').getTime()
    );
    expect(scheduledAt.toISOString()).toBe('2026-06-11T12:00:00.010Z');
  });

  it('skips a post already claimed by its original run before redispatch', async () => {
    // A post due in the transition window can be claimed by its original run
    // (QUEUE -> PUBLISHING) before resume's redispatch reads it. Redispatching
    // would cancel that publish and then mark the post "Already posted".
    const { service, postsRepository, postsService } = build({
      organization: { pausedAt: new Date('2026-06-10T11:59:59.000Z') },
      postsRepository: {
        getFutureQueuedPosts: vi.fn().mockResolvedValue([
          futurePost('post-claimed'),
          futurePost('post-still-queued'),
        ]),
        getPublishState: vi.fn(async (id: string) =>
          id === 'post-claimed'
            ? { state: 'PUBLISHING', pausedAt: null }
            : { state: 'QUEUE', pausedAt: null }
        ),
      },
    });

    await service.resume('org-1', 'admin');

    expect(postsRepository.getPublishState).toHaveBeenCalledWith(
      'post-claimed',
      'org-1'
    );
    expect(postsService.startWorkflow).toHaveBeenCalledTimes(1);
    expect(postsService.startWorkflow).toHaveBeenCalledWith(
      'x',
      'post-still-queued',
      'org-1',
      'QUEUE',
      'v1',
      { cancelExisting: false }
    );
  });

  it('holds missed posts before clearing the organization pause', async () => {
    const { service, postsRepository, organizationService } = build({
      organization: { pausedAt: new Date('2026-06-01T00:00:00.000Z') },
    });

    await service.resume('org-1', 'admin');

    expect(postsRepository.markMissedQueuedPosts).toHaveBeenCalledBefore(
      organizationService.resume
    );
  });

  it('continues recurring redispatch when one repeat workflow fails', async () => {
    const pausedAt = new Date('2026-06-01T00:00:00.000Z');
    const recurring = ['repeat-1', 'repeat-2'].map((id) => ({
      id,
      publishDate: pausedAt,
      intervalInDays: 1,
      integration: { providerIdentifier: 'x', providerVersion: 'v1' },
    }));
    const { service, postsService, auditService } = build({
      organization: { pausedAt },
      postsRepository: {
        getRecurringPublishedPosts: vi.fn().mockResolvedValue(recurring),
      },
    });
    const warn = vi
      .spyOn((service as any).logger, 'warn')
      .mockImplementation(() => undefined);
    postsService.startRepeatWorkflow.mockRejectedValueOnce(
      new Error('inngest down')
    );

    await service.resume('org-1', 'admin');

    expect(postsService.startRepeatWorkflow).toHaveBeenCalledTimes(2);
    expect(sendMock).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'post/resume' })
    );
    expect(auditService.record).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('repeat-1'));
  });

  it('clears the organization pause before redispatching workflows', async () => {
    const calls: string[] = [];
    const { service, organization, postsService, organizationService } = build({
      organization: { pausedAt: new Date('2026-06-01T00:00:00.000Z') },
    });
    organizationService.resume.mockImplementation(async () => {
      calls.push('resume');
      organization.pausedAt = null;
      organization.pausedById = null;
      return { count: 1, pendingAt: new Date() };
    });
    postsService.startWorkflow.mockImplementation(async () => {
      calls.push('dispatch');
    });

    await service.resume('org-1', 'admin');

    expect(calls[0]).toBe('resume');
    expect(organizationService.resume).toHaveBeenCalledBefore(
      postsService.startWorkflow
    );
  });

  it('redispatches and emits resume only for the winning concurrent transition', async () => {
    const { service, organization, postsService, organizationService, auditService } =
      build({
        organization: { pausedAt: new Date('2026-06-01T00:00:00.000Z') },
      });
    organizationService.resume.mockImplementation(async () => {
      if (!organization.pausedAt) {
        return { count: 0, pendingAt: null };
      }
      organization.pausedAt = null;
      organization.pausedById = null;
      return { count: 1, pendingAt: new Date() };
    });

    await Promise.all([
      service.resume('org-1', 'admin'),
      service.resume('org-1', 'admin'),
    ]);

    expect(organizationService.resume).toHaveBeenCalledTimes(2);
    expect(postsService.startWorkflow).toHaveBeenCalledTimes(2);
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(auditService.record).toHaveBeenCalledTimes(1);
  });

  it('clears a completed resume dispatch intent', async () => {
    const pausedAt = new Date('2026-06-01T00:00:00.000Z');
    const pendingAt = new Date('2026-06-10T12:00:00.000Z');
    const { service, organizationService } = build({ organization: { pausedAt } });

    await service.resume('org-1', 'admin');

    expect(organizationService.completeResumeDispatch).toHaveBeenCalledWith(
      'org-1',
      pendingAt,
      pendingAt
    );
  });

  it('retries a failed wake dispatch while already unpaused without repeating the transition', async () => {
    const pausedAt = new Date('2026-06-01T00:00:00.000Z');
    const { service, organization, postsRepository, organizationService, auditService } = build({
      organization: { pausedAt },
    });
    sendMock.mockRejectedValueOnce(new Error('inngest down'));

    await service.resume('org-1', 'admin');

    expect(organizationService.completeResumeDispatch).not.toHaveBeenCalled();
    expect(organization.resumeDispatchPendingAt).toEqual(
      new Date('2026-06-10T12:00:00.000Z')
    );

    await service.resume('org-1', 'admin');

    expect(sendMock).toHaveBeenCalledTimes(2);
    expect(organizationService.resume).toHaveBeenCalledTimes(1);
    expect(postsRepository.markMissedQueuedPosts).toHaveBeenCalledTimes(1);
    expect(auditService.record).toHaveBeenCalledTimes(1);
    expect(organizationService.completeResumeDispatch).toHaveBeenCalledWith(
      'org-1',
      new Date('2026-06-10T12:00:00.000Z'),
      new Date('2026-06-10T12:00:00.000Z')
    );
  });

  it('retries a failed recurring restart after the retry time', async () => {
    const pausedAt = new Date('2026-06-01T00:00:00.000Z');
    const recurring = {
      id: 'repeat-1',
      publishDate: pausedAt,
      intervalInDays: 1,
      integration: { providerIdentifier: 'x', providerVersion: 'v1' },
    };
    const { service, postsService, organizationService, auditService } = build({
      organization: { pausedAt },
      postsRepository: {
        getRecurringPublishedPosts: vi.fn().mockResolvedValue([recurring]),
      },
    });
    postsService.startRepeatWorkflow.mockRejectedValueOnce(
      new Error('publish send failed')
    );

    await service.resume('org-1', 'admin');
    expect(organizationService.completeResumeDispatch).not.toHaveBeenCalled();

    vi.setSystemTime(new Date('2026-06-13T12:00:00.000Z'));
    await service.resume('org-1', 'admin');

    expect(postsService.startRepeatWorkflow).toHaveBeenCalledTimes(2);
    expect(postsService.startRepeatWorkflow).toHaveBeenNthCalledWith(
      2,
      'x',
      'repeat-1',
      'org-1',
      '2026-06-14T00:00:00.000Z',
      'v1'
    );
    expect(auditService.record).toHaveBeenCalledTimes(1);
    expect(organizationService.completeResumeDispatch).toHaveBeenCalledTimes(1);
  });

  it('allows only one concurrent recovery claim to restart a repeat', async () => {
    const pausedAt = new Date('2026-06-01T00:00:00.000Z');
    const pendingAt = new Date('2026-06-10T12:00:00.000Z');
    const recurring = {
      id: 'repeat-1',
      publishDate: pausedAt,
      intervalInDays: 1,
      integration: { providerIdentifier: 'x', providerVersion: 'v1' },
    };
    const { service, postsService, organizationService } = build({
      organization: {
        resumeDispatchPausedAt: pausedAt,
        resumeDispatchPendingAt: pendingAt,
      },
      postsRepository: {
        getRecurringPublishedPosts: vi.fn().mockResolvedValue([recurring]),
      },
    });
    organizationService.claimResumeDispatch
      .mockResolvedValueOnce(pendingAt)
      .mockResolvedValueOnce(null);

    await Promise.all([
      service.resume('org-1', 'admin'),
      service.resume('org-1', 'admin'),
    ]);

    expect(organizationService.claimResumeDispatch).toHaveBeenCalledTimes(2);
    expect(postsService.startRepeatWorkflow).toHaveBeenCalledTimes(1);
    expect(organizationService.completeResumeDispatch).toHaveBeenCalledTimes(1);
  });

  it('keeps an earlier unfinished intent through a new pause and resume cycle', async () => {
    const originalPause = new Date('2026-06-01T00:00:00.000Z');
    const newPause = new Date('2026-06-09T12:00:00.000Z');
    const oldPendingAt = new Date('2026-06-02T00:00:00.000Z');
    const recurring = {
      id: 'repeat-1',
      publishDate: originalPause,
      intervalInDays: 10,
      integration: { providerIdentifier: 'x', providerVersion: 'v1' },
    };
    const { service, postsRepository, postsService, organizationService } = build({
      organization: {
        pausedAt: newPause,
        resumeDispatchPausedAt: originalPause,
        resumeDispatchPendingAt: oldPendingAt,
      },
      postsRepository: {
        getRecurringPublishedPosts: vi.fn().mockResolvedValue([recurring]),
      },
    });

    await service.resume('org-1', 'admin');

    expect(postsRepository.markPostPaused).toHaveBeenCalledWith(
      'repeat-1',
      'org-1',
      originalPause
    );
    expect(postsService.startRepeatWorkflow).toHaveBeenCalledWith(
      'x',
      'repeat-1',
      'org-1',
      '2026-06-11T00:00:00.000Z',
      'v1'
    );
    expect(organizationService.completeResumeDispatch).toHaveBeenCalledWith(
      'org-1',
      new Date('2026-06-10T12:00:00.000Z'),
      new Date('2026-06-10T12:00:00.000Z')
    );
    expect(organizationService.completeResumeDispatch).not.toHaveBeenCalledWith(
      'org-1',
      oldPendingAt,
      expect.anything()
    );
  });

  it('returns immediately without side effects when the organization is not paused and has no pending dispatch', async () => {
    const { service, postsRepository, postsService, organizationService } = build();

    await service.resume('org-1', 'admin');

    expect(postsRepository.markMissedQueuedPosts).not.toHaveBeenCalled();
    expect(postsService.startWorkflow).not.toHaveBeenCalled();
    expect(organizationService.resume).not.toHaveBeenCalled();
  });
});
