import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@postmill-ai/nestjs-libraries/inngest/inngest.client', () => ({
  inngest: {
    send: vi.fn(),
    createFunction: vi.fn(),
  },
}));

import { inngest } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { createPaymentsReminders } from './payments-reminders';
import { createMockStep, captureFunctionHandler } from '../test/step.mock';

describe('createPaymentsReminders', () => {
  let paymentsService: { sendUpcomingReminders: ReturnType<typeof vi.fn> };
  let runRepo: any;
  let getHandler: () => any;

  beforeEach(() => {
    vi.clearAllMocks();
    paymentsService = {
      sendUpcomingReminders: vi.fn().mockResolvedValue({ checked: 0, synced: 0, reminded: 0, failed: 0 }),
    };
    runRepo = {
      recordStart: vi.fn().mockResolvedValue('2020-01-01T00:00:00.000Z'),
      recordComplete: vi.fn().mockResolvedValue(undefined),
      recordFailed: vi.fn().mockResolvedValue(undefined),
    };
    getHandler = captureFunctionHandler(vi.mocked(inngest.createFunction));
    createPaymentsReminders(paymentsService as any, runRepo);
  });

  it('registers a daily UTC cron', () => {
    expect(inngest.createFunction).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'payments-renewal-reminders',
        triggers: [{ cron: 'TZ=UTC 45 3 * * *' }],
      }),
      expect.any(Function),
    );
  });

  it('runs the tracked reminder sweep', async () => {
    const step = createMockStep();
    await getHandler()({ step });
    expect(step.run).toHaveBeenCalledWith('send-upcoming-payment-reminders', expect.any(Function));
    expect(paymentsService.sendUpcomingReminders).toHaveBeenCalled();
    expect(runRepo.recordStart).toHaveBeenCalledWith('payments-renewal-reminders');
    expect(runRepo.recordComplete).toHaveBeenCalled();
  });
});
