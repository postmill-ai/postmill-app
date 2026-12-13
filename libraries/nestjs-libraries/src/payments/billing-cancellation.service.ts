import { Injectable, Logger } from '@nestjs/common';
import { Organization, User } from '@prisma/client';
import { CancellationFeedbackService, CancellationFeedbackInput } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/cancellation-feedback.service';
import { SubscriptionService } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import { NotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service';
import { PaymentsService } from '@postmill-ai/nestjs-libraries/payments/payments.service';

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character]!);

@Injectable()
export class BillingCancellationService {
  private readonly _logger = new Logger(BillingCancellationService.name);

  constructor(
    private readonly _payments: PaymentsService,
    private readonly _subscriptions: SubscriptionService,
    private readonly _feedback: CancellationFeedbackService,
    private readonly _notifications: NotificationService
  ) {}

  async cancel(
    organization: Organization,
    user: User,
    input: CancellationFeedbackInput
  ) {
    const subscription = await this._subscriptions.getSubscription(organization.id);
    const result = await this._payments.cancelAtPeriodEnd(organization.id);

    if (subscription && (input.reason || input.feedback?.trim())) {
      await this._bestEffort('feedback persistence', () =>
        this._feedback.recordAfterCancellation(
          organization.id,
          user.id,
          input,
          subscription.subscriptionTier
        )
      );
    }

    await this._bestEffort('operator notification', () =>
      this._notifications.sendEmail(
        process.env.EMAIL_FROM_ADDRESS,
        'Subscription Cancelled',
        `Organization ${escapeHtml(organization.name)} has cancelled their subscription because: ${escapeHtml(
          [input.reason, input.feedback?.trim()].filter(Boolean).join(' — ') || 'No feedback provided'
        )}`,
        user.email
      )
    );

    return result;
  }

  resume(organizationId: string) {
    return this._payments.resumeSubscription(organizationId);
  }

  submitFeedback(
    organizationId: string,
    userId: string,
    input: CancellationFeedbackInput
  ) {
    return this._feedback.recordScheduledCancellationFeedback(
      organizationId,
      userId,
      input
    );
  }

  private async _bestEffort(label: string, action: () => Promise<unknown>) {
    try {
      await action();
    } catch (error) {
      this._logger.warn(
        `Cancellation ${label} failed: ${(error as Error)?.message || String(error)}`
      );
    }
  }
}
