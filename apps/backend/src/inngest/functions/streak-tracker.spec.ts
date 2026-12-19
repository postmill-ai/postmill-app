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

  it('registers a streak/start event handler with cancelOn', () => {
    expect(inngest.createFunction).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'streak-tracker',
        cancelOn: [
          {
            event: 'streak/cancel',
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
    const HOUR = 60 * 60 * 1000;
    const day1 = Date.parse('2026-12-01T09:00:00.000Z');
    const day2 = Date.parse('2026-12-02T06:00:00.000Z'); // 21h later
    vi.useFakeTimers();
    vi.setSystemTime(day1);

    try {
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
      const activeRuns = new Set<{
        organizationId: string;
        cancelled: boolean;
        timers: ReturnType<typeof setTimeout>[];
      }>();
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

      // Minimal model of Inngest's 24h event-id dedupe, cancelOn, and durable
      // sleep steps, driven by the events the real PostActivity emits.
      const deliver = async (payload: any) => {
        const events = Array.isArray(payload) ? payload : [payload];
        for (const event of events) {
          const now = Date.now();
          if (event.id) {
            const previous = seenIds.get(event.id);
            if (previous !== undefined && now - previous < 24 * HOUR) {
              continue;
            }
            seenIds.set(event.id, now);
          }

          if (event.name === 'streak/cancel') {
            for (const run of [...activeRuns]) {
              if (run.organizationId === event.data.organizationId) {
                run.cancelled = true;
                run.timers.forEach((timer) => clearTimeout(timer));
                activeRuns.delete(run);
              }
            }
            continue;
          }

          if (event.name !== 'streak/start') {
            continue;
          }

          const run = {
            organizationId: event.data.organizationId,
            cancelled: false,
            timers: [] as ReturnType<typeof setTimeout>[],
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
        }
        await flush();
      };

      const sendMock = vi.mocked(inngest.send);
      sendMock.mockImplementation(((event: any) => deliver(event)) as any);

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

      // Day 1 publish starts the tracker and seeds streakSince.
      await publishActivity.postSocial(
        integration,
        [post('p1') as any],
        new Date(day1).toISOString()
      );
      expect(streakSince?.getTime()).toBe(day1);
      expect(activeRuns.size).toBe(1);

      // Day 2, 21h later (before the day-1 tracker's 22h reminder): publish again.
      await vi.advanceTimersByTimeAsync(day2 - day1);
      expect(postActivity.notifyStreakReminder).not.toHaveBeenCalled();
      expect(streakSince?.getTime()).toBe(day1);

      await publishActivity.postSocial(
        integration,
        [post('p2') as any],
        new Date(day2).toISOString()
      );
      // Old run cancelled; the restarted tracker is the only active run.
      expect(activeRuns.size).toBe(1);
      expect(streakSince?.getTime()).toBe(day1);

      // Advance past the day-1 tracker's 22h reminder (day2 07:00) and 24h end
      // (day2 09:00), up to 21h after the day-2 publish (day3 03:00).
      await vi.advanceTimersByTimeAsync(21 * HOUR);
      expect(postActivity.notifyStreakReminder).not.toHaveBeenCalled();
      expect(emailActivity.setStreak).not.toHaveBeenCalledWith('org-1', 'end');
      expect(streakSince?.getTime()).toBe(day1);
    } finally {
      vi.useRealTimers();
      vi.mocked(inngest.send).mockReset();
    }
  });
});
