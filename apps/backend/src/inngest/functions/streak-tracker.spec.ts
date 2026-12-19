import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@postmill-ai/nestjs-libraries/inngest/inngest.client', () => ({
  inngest: {
    send: vi.fn(),
    createFunction: vi.fn(),
  },
  isInngestEnabled: () => true,
}));

import { inngest } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { streakStartEvent } from '@postmill-ai/nestjs-libraries/inngest/inngest.types';
import { PostActivity } from '@postmill-ai/nestjs-libraries/inngest/activities/post.activity';
import { createStreakTracker } from './streak-tracker';
import { createMockStep, captureFunctionHandler } from '../test/step.mock';

const HOUR = 60 * 60 * 1000;

type ActiveRun = {
  organizationId: string;
  cancelled: boolean;
  timers: ReturnType<typeof setTimeout>[];
};

describe('createStreakTracker', () => {
  let emailActivity: {
    setStreak: ReturnType<typeof vi.fn>;
  };
  let postActivity: {
    notifyStreakReminder: ReturnType<typeof vi.fn>;
  };
  let getHandler: () => any;

  beforeEach(() => {
    vi.clearAllMocks();

    emailActivity = {
      setStreak: vi.fn().mockResolvedValue(undefined),
    };
    postActivity = {
      notifyStreakReminder: vi.fn().mockResolvedValue(undefined),
    };

    getHandler = captureFunctionHandler(vi.mocked(inngest.createFunction));
    createStreakTracker(emailActivity as any, postActivity as any);
  });

  const buildRuntime = () => {
    // Mirror the repository's setStreak semantics: 'start' only seeds a
    // streak when none exists; 'end' clears it.
    let streakSince: Date | null = null;
    emailActivity.setStreak.mockImplementation(
      async (_orgId: string, type: 'start' | 'end') => {
        if (type === 'start') {
          if (streakSince === null) {
            streakSince = new Date();
          }
        } else {
          streakSince = null;
        }
      }
    );

    const seenIds = new Map<string, number>();
    const activeRuns = new Set<ActiveRun>();
    const flush = async () => {
      for (let i = 0; i < 20; i++) {
        await Promise.resolve();
      }
    };
    const parseDuration = (duration: string) => {
      if (duration === '22h') return 22 * HOUR;
      if (duration === '2h') return 2 * HOUR;
      throw new Error(`unexpected sleep duration: ${duration}`);
    };
    const cancelRuns = (organizationId: string) => {
      for (const run of [...activeRuns]) {
        if (run.organizationId === organizationId) {
          run.cancelled = true;
          run.timers.forEach((timer) => clearTimeout(timer));
          activeRuns.delete(run);
        }
      }
    };

    // Minimal model of Inngest's 24h event-id dedupe, cancelOn (matching both
    // the streak/cancel and streak/start rules keyed by organizationId), and
    // durable sleep steps, driven by the events the real PostActivity emits.
    const deliverEvent = (event: any) => {
      const now = Date.now();
      if (event.id) {
        const previous = seenIds.get(event.id);
        if (previous !== undefined && now - previous < 24 * HOUR) {
          return;
        }
        seenIds.set(event.id, now);
      }

      if (event.name === 'streak/cancel') {
        cancelRuns(event.data.organizationId);
        return;
      }

      if (event.name !== 'streak/start') {
        return;
      }

      // A new start supersedes any earlier tracker for the same org (the
      // function's streak/start cancelOn rule).
      cancelRuns(event.data.organizationId);

      const run: ActiveRun = {
        organizationId: event.data.organizationId,
        cancelled: false,
        timers: [],
      };
      activeRuns.add(run);
      const step = {
        run: vi.fn(async (_id: string, fn: () => any) => {
          if (run.cancelled) throw new Error('cancelled');
          return fn();
        }),
        sleep: vi.fn(
          (_id: string, duration: string) =>
            new Promise<void>((resolve) => {
              const timer = setTimeout(() => {
                if (!run.cancelled) resolve();
              }, parseDuration(duration));
              run.timers.push(timer);
            })
        ),
      };
      void Promise.resolve(getHandler()({ step, event }))
        .catch(() => {})
        .finally(() => activeRuns.delete(run));
    };

    const deliver = async (payload: any) => {
      const events = Array.isArray(payload) ? payload : [payload];
      for (const event of events) {
        deliverEvent(event);
      }
      await flush();
    };

    return {
      deliver,
      deliverEvent,
      flush,
      activeRuns,
      getStreakSince: () => streakSince,
    };
  };

  const buildPublishActivity = () => {
    const publishSpy = vi.fn().mockResolvedValue([{ postId: 'x1' }]);
    const publishActivity = new PostActivity(
      {
        updateTags: vi.fn(async (_orgId: string, posts: any[]) => posts),
        updateMedia: vi.fn(async () => []),
      } as any,
      {} as any,
      {} as any,
      {
        getSocialIntegration: vi
          .fn()
          .mockResolvedValue({ editor: 'normal', post: publishSpy }),
        requireClientInformation: vi.fn(async () => ({})),
      } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        resolve: vi.fn(async () => undefined),
        run: vi.fn(async (_integration: any, op: () => any) => op()),
      } as any,
      {} as any,
      { isDeleted: vi.fn(async () => false) } as any
    );
    const integration = {
      id: 'int-1',
      organizationId: 'org-1',
      providerIdentifier: 'x',
      internalId: 'x-1',
      token: 'TOKEN',
    } as any;
    const post = (id: string): any => ({
      id,
      content: 'Hello',
      campaignId: null,
      image: '[]',
      settings: '{}',
    });
    return { publishActivity, publishSpy, integration, post };
  };

  it('registers a streak/start event handler with cancelOn for cancel and start', () => {
    expect(inngest.createFunction).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'streak-tracker',
        cancelOn: [
          {
            event: 'streak/cancel',
            if: 'async.data.organizationId == event.data.organizationId',
          },
          {
            event: 'streak/start',
            if: 'async.data.organizationId == event.data.organizationId',
          },
        ],
        triggers: [streakStartEvent],
      }),
      expect.any(Function)
    );
  });

  it('sets streak start, waits 22h, sends reminders, waits 2h, then sets streak end', async () => {
    const step = createMockStep();
    const event = { data: { organizationId: 'org-1' } };

    await getHandler()({ step, event });

    expect(step.run).toHaveBeenCalledWith('set-streak-start', expect.any(Function));
    expect(emailActivity.setStreak).toHaveBeenCalledWith('org-1', 'start');

    expect(step.sleep).toHaveBeenCalledWith('wait-22h', '22h');

    expect(step.run).toHaveBeenCalledWith('send-reminder', expect.any(Function));
    expect(postActivity.notifyStreakReminder).toHaveBeenCalledWith('org-1');

    expect(step.sleep).toHaveBeenCalledWith('wait-2h', '2h');

    expect(step.run).toHaveBeenCalledWith('set-streak-end', expect.any(Function));
    expect(emailActivity.setStreak).toHaveBeenCalledWith('org-1', 'end');
  });

  it('keeps the streak across consecutive-day publishes and never sends the stale reminder (KAN-2759)', async () => {
    const day1 = Date.parse('2026-12-01T09:00:00.000Z');
    const day2 = Date.parse('2026-12-02T06:00:00.000Z'); // 21h later
    vi.useFakeTimers();
    vi.setSystemTime(day1);

    try {
      const runtime = buildRuntime();
      const { publishActivity, integration, post } = buildPublishActivity();
      vi.mocked(inngest.send).mockImplementation(((payload: any) =>
        runtime.deliver(payload)) as any);

      // Day 1 publish starts the tracker and seeds streakSince.
      await publishActivity.postSocial(
        integration,
        [post('p1') as any],
        new Date(day1).toISOString()
      );
      expect(runtime.getStreakSince()?.getTime()).toBe(day1);
      expect(runtime.activeRuns.size).toBe(1);

      // Day 2, 21h later (before the day-1 tracker's 22h reminder): publish again.
      await vi.advanceTimersByTimeAsync(day2 - day1);
      expect(postActivity.notifyStreakReminder).not.toHaveBeenCalled();
      expect(runtime.getStreakSince()?.getTime()).toBe(day1);

      await publishActivity.postSocial(
        integration,
        [post('p2') as any],
        new Date(day2).toISOString()
      );
      // Old run cancelled; the restarted tracker is the only active run.
      expect(runtime.activeRuns.size).toBe(1);
      expect(runtime.getStreakSince()?.getTime()).toBe(day1);

      // Advance past the day-1 tracker's 22h reminder (day2 07:00) and 24h end
      // (day2 09:00), up to 21h after the day-2 publish (day3 03:00).
      await vi.advanceTimersByTimeAsync(21 * HOUR);
      expect(postActivity.notifyStreakReminder).not.toHaveBeenCalled();
      expect(emailActivity.setStreak).not.toHaveBeenCalledWith('org-1', 'end');
      expect(runtime.getStreakSince()?.getTime()).toBe(day1);
    } finally {
      vi.useRealTimers();
      vi.mocked(inngest.send).mockReset();
    }
  });

  it('leaves the previous tracker intact when a publish batch is rejected (KAN-2759)', async () => {
    const day1 = Date.parse('2026-12-01T09:00:00.000Z');
    vi.useFakeTimers();
    vi.setSystemTime(day1);

    try {
      const runtime = buildRuntime();
      const { publishActivity, integration, post } = buildPublishActivity();
      const sendMock = vi.mocked(inngest.send);
      sendMock.mockImplementation(((payload: any) =>
        runtime.deliver(payload)) as any);

      await publishActivity.postSocial(
        integration,
        [post('p1') as any],
        new Date(day1).toISOString()
      );
      expect(runtime.activeRuns.size).toBe(1);

      // Next day publish: the single cancel/start batch request fails, so the
      // day-1 tracker must remain active and still close the streak.
      await vi.advanceTimersByTimeAsync(21 * HOUR);
      sendMock.mockRejectedValueOnce(new Error('Inngest event API unavailable'));
      await publishActivity.postSocial(
        integration,
        [post('p2') as any],
        new Date(day1 + 21 * HOUR).toISOString()
      );
      expect(runtime.activeRuns.size).toBe(1);
      expect(runtime.getStreakSince()?.getTime()).toBe(day1);

      // The untouched day-1 tracker sends its 22h reminder and ends at 24h.
      await vi.advanceTimersByTimeAsync(HOUR);
      expect(postActivity.notifyStreakReminder).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2 * HOUR);
      await runtime.flush();
      expect(emailActivity.setStreak).toHaveBeenCalledWith('org-1', 'end');
      expect(runtime.getStreakSince()).toBeNull();
      expect(runtime.activeRuns.size).toBe(0);
    } finally {
      vi.useRealTimers();
      vi.mocked(inngest.send).mockReset();
    }
  });

  it('leaves one active tracker and one reminder when channel publishes run concurrently (KAN-2759)', async () => {
    const day1 = Date.parse('2026-12-01T09:00:00.000Z');
    vi.useFakeTimers();
    vi.setSystemTime(day1);

    try {
      const runtime = buildRuntime();
      const { publishActivity, integration, post } = buildPublishActivity();
      const sendMock = vi.mocked(inngest.send);
      sendMock.mockImplementation(((payload: any) =>
        runtime.deliver(payload)) as any);

      // Day 1 starts the org's tracker.
      await publishActivity.postSocial(
        integration,
        [post('p1') as any],
        new Date(day1).toISOString()
      );
      expect(runtime.activeRuns.size).toBe(1);

      // Two channels publish concurrently: capture both batch requests and
      // then deliver them in the worst-case interleaved order (all cancels
      // before all starts) to prove cross-request ordering cannot strand two
      // active trackers.
      const captured: any[][] = [];
      sendMock.mockImplementation(((payload: any) => {
        captured.push(payload);
        return Promise.resolve();
      }) as any);
      await Promise.all([
        publishActivity.postSocial(
          integration,
          [post('p2') as any],
          new Date(day1 + 10 * HOUR).toISOString()
        ),
        publishActivity.postSocial(
          integration,
          [post('p3') as any],
          new Date(day1 + 10 * HOUR).toISOString()
        ),
      ]);
      expect(captured).toHaveLength(2);
      const events = captured.flat();
      expect(events.filter((e) => e.name === 'streak/cancel')).toHaveLength(2);
      expect(events.filter((e) => e.name === 'streak/start')).toHaveLength(2);
      const cancels = events.filter((e) => e.name === 'streak/cancel');
      const starts = events.filter((e) => e.name === 'streak/start');
      for (const event of [...cancels, ...starts]) {
        runtime.deliverEvent(event);
      }
      await runtime.flush();

      expect(runtime.activeRuns.size).toBe(1);
      expect(runtime.getStreakSince()?.getTime()).toBe(day1);

      // Only the surviving latest tracker sends one reminder and one end.
      await vi.advanceTimersByTimeAsync(22 * HOUR);
      expect(postActivity.notifyStreakReminder).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2 * HOUR);
      await runtime.flush();
      expect(
        emailActivity.setStreak.mock.calls.filter(([, type]) => type === 'end')
      ).toHaveLength(1);
      expect(runtime.getStreakSince()).toBeNull();
      expect(runtime.activeRuns.size).toBe(0);
    } finally {
      vi.useRealTimers();
      vi.mocked(inngest.send).mockReset();
    }
  });
});
