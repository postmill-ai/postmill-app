import { Injectable } from '@nestjs/common';
import { NotificationDigestService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification-digest.service';
import { NotificationPreferenceService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification-preference.service';
import { EmailService } from '@postmill-ai/nestjs-libraries/services/email.service';
import { DigestFrequency } from '@postmill-ai/nestjs-libraries/dtos/notifications/notification-preference.dto';
import { escapeHtml } from '@postmill-ai/nestjs-libraries/utils/escape.html';

export type DigestTarget = {
  userId: string;
  email: string;
  organizationId: string;
  frequency: Extract<DigestFrequency, 'daily' | 'weekly'>;
};

@Injectable()
export class DigestActivity {
  constructor(
    private _digestService: NotificationDigestService,
    private _preferenceService: NotificationPreferenceService,
    private _emailService: EmailService,
  ) {}

  async getPendingDigestTargets(
    frequency: Extract<DigestFrequency, 'daily' | 'weekly'>
  ): Promise<Omit<DigestTarget, 'frequency'>[]> {
    const rows = await this._preferenceService.getPreferencesByDigestFrequency(frequency);
    const targets: Omit<DigestTarget, 'frequency'>[] = [];

    for (const row of rows) {
      const organizationIds = await this._digestService.getOrganizationIdsForUser(row.userId);
      for (const organizationId of organizationIds) {
        targets.push({ userId: row.userId, email: row.user.email, organizationId });
      }
    }

    return targets;
  }

  async sendOneDigest(target: DigestTarget): Promise<{ sent: boolean }> {
    const { userId, email, organizationId, frequency } = target;

    const pending = await this._digestService.claimPendingForUser(userId, organizationId);
    if (pending.length === 0) {
      return { sent: false };
    }

    const deliveryId = pending[0].deliveryId;
    if (!deliveryId) {
      throw new Error('Claimed digest batch is missing its delivery id');
    }

    // A retry after enqueueing only needs to finish finding/deleting the
    // batch. Re-enqueueing would duplicate the email once the minute-bucketed
    // default event id no longer matches, so only the first attempt sends.
    if (!pending[0].deliveryEnqueuedAt) {
      // KAN-1401: queued titles/messages are stored raw (they are also read back as
      // plain data); escape them where they become digest HTML.
      const body = pending
        .map(
          (item) =>
            item.html ||
            `<p><strong>${escapeHtml(item.title)}</strong><br/>${escapeHtml(item.message)}</p>`
        )
        .join('');

      await this._emailService.sendEmail(
        email,
        `[Postmill] ${frequency === 'daily' ? 'Daily' : 'Weekly'} digest`,
        body,
        'top',
        undefined,
        `digest_delivery_${deliveryId}`
      );

      await this._digestService.markDeliveryEnqueued(deliveryId);
    }

    await this._digestService.deleteByDeliveryId(deliveryId);
    return { sent: true };
  }

  async sendPendingDigests(frequency: Extract<DigestFrequency, 'daily' | 'weekly'>): Promise<{
    sent: number;
    failed: number;
  }> {
    const targets = await this.getPendingDigestTargets(frequency);

    let sent = 0;
    let failed = 0;

    for (const target of targets) {
      try {
        const result = await this.sendOneDigest({ ...target, frequency });
        if (result.sent) {
          sent++;
        }
      } catch (err) {
        failed++;
      }
    }

    return { sent, failed };
  }
}
