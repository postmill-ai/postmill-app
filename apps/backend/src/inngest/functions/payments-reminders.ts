import { inngest } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { PaymentsService } from '@postmill-ai/nestjs-libraries/payments/payments.service';
import { InngestRunService } from '@postmill-ai/nestjs-libraries/inngest/inngest-run.service';
import { trackRun } from './track-run';

export const createPaymentsReminders = (
  paymentsService: PaymentsService,
  runRepo: InngestRunService
) =>
  inngest.createFunction(
    { id: 'payments-renewal-reminders', triggers: [{ cron: 'TZ=UTC 45 3 * * *' }] },
    async ({ step }) =>
      trackRun(step, runRepo, 'payments-renewal-reminders', async () =>
        step.run('send-upcoming-payment-reminders', () =>
          paymentsService.sendUpcomingReminders()
        )
      )
  );
