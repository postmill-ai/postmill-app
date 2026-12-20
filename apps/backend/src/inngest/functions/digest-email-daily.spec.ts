import { describe, it, expect, vi, beforeEach } from 'vitest';
import dayjs from 'dayjs';

vi.mock('@postmill-ai/nestjs-libraries/inngest/inngest.client', () => ({
  inngest: {
    send: vi.fn(),
    createFunction: vi.fn(),
  },
}));

import { inngest } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import {
  createDigestEmailDaily,
  createDigestSendOne,
} from './digest-email-daily';
import { captureFunctionHandler, createMockStep } from '../test/step.mock';

const target = (suffix: string) => ({
  userId: `user-${suffix}`,
  email: `${suffix}@b.com`,
  organizationId: `org-${suffix}`,
});

const makeActivity = () => ({
  getPendingDigestTargets: vi
    .fn()
    .mockImplementation(async (frequency: string) => {
      if (frequency === 'daily') return [target('daily')];
      if (frequency === 'instant') return [target('instant')];
      return [];
    }),
});

describe('createDigestEmailDaily', () => {
  let digestActivity: ReturnType<typeof makeActivity>;
  let getHandler: () => any;

  beforeEach(() => {
    vi.clearAllMocks();
    digestActivity = makeActivity();
    getHandler = captureFunctionHandler(vi.mocked(inngest.createFunction));
    createDigestEmailDaily(digestActivity as any);
  });

  it('registers the daily 09:00 ET digest cron', () => {
    expect(inngest.createFunction).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'digest-email-daily',
        triggers: [{ cron: 'TZ=America/New_York 0 9 * * *' }],
      }),
      expect.any(Function),
    );
  });

  it('fans out daily digests and one-off sweeps for stranded instant rows', async () => {
    const step = createMockStep();

    const result = await getHandler()({ step });

    expect(step.run).toHaveBeenCalledWith(
      'get-daily-digest-targets',
      expect.any(Function),
    );
    expect(step.run).toHaveBeenCalledWith(
      'get-instant-digest-leftovers',
      expect.any(Function),
    );
    expect(digestActivity.getPendingDigestTargets).toHaveBeenCalledWith(
      'daily',
    );
    expect(digestActivity.getPendingDigestTargets).toHaveBeenCalledWith(
      'instant',
    );

    const today = dayjs().format('YYYY-MM-DD');
    expect(step.sendEvent).toHaveBeenCalledWith('fan-out-daily-digests', [
      {
        name: 'digest/send-one',
        data: {
          userId: 'user-daily',
          email: 'daily@b.com',
          organizationId: 'org-daily',
          frequency: 'daily',
        },
        id: `digest:daily:user-daily:org-daily:${today}`,
      },
      {
        name: 'digest/send-one',
        data: {
          userId: 'user-instant',
          email: 'instant@b.com',
          organizationId: 'org-instant',
          frequency: 'instant',
        },
        id: `digest:instant:user-instant:org-instant:${today}`,
      },
    ]);
    expect(result).toEqual({ fannedOut: 2 });
  });

  it('uses a stable instant event id so a cron retry dedupes the sweep', async () => {
    const step = createMockStep();

    await getHandler()({ step });
    await getHandler()({ step });

    const first = step.sendEvent.mock.calls[0][1][1];
    const second = step.sendEvent.mock.calls[1][1][1];
    expect(first.id).toBe(second.id);
    expect(first.data.frequency).toBe('instant');
  });

  it('does not fan out when there are no scheduled or stranded targets', async () => {
    digestActivity.getPendingDigestTargets.mockResolvedValue([]);
    const step = createMockStep();

    const result = await getHandler()({ step });

    expect(step.sendEvent).not.toHaveBeenCalled();
    expect(result).toEqual({ fannedOut: 0 });
  });
});

describe('createDigestSendOne', () => {
  let digestActivity: ReturnType<typeof makeActivity> & {
    sendOneDigest: ReturnType<typeof vi.fn>;
  };
  let getHandler: () => any;

  beforeEach(() => {
    vi.clearAllMocks();
    digestActivity = {
      ...makeActivity(),
      sendOneDigest: vi.fn().mockResolvedValue({ sent: true }),
    };
    getHandler = captureFunctionHandler(vi.mocked(inngest.createFunction));
    createDigestSendOne(digestActivity as any);
  });

  it('registers the send-one handler with a bounded concurrency cap', () => {
    expect(inngest.createFunction).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'digest-send-one',
        concurrency: 5,
      }),
      expect.any(Function),
    );
  });

  it('sends one digest for the event target with the event id as claim token', async () => {
    const step = createMockStep();
    const event = {
      id: 'digest:daily:user-1:org-1:2026-01-01',
      data: {
        userId: 'user-1',
        email: 'a@b.com',
        organizationId: 'org-1',
        frequency: 'daily',
      },
    };

    const result = await getHandler()({ step, event });

    expect(step.run).toHaveBeenCalledWith('send-one-digest', expect.any(Function));
    expect(digestActivity.sendOneDigest).toHaveBeenCalledWith(event.data, event.id);
    expect(result).toEqual({ sent: true });
  });
});
