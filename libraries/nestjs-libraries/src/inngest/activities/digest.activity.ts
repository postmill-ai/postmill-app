import { Injectable, Logger } from '@nestjs/common';
import {
  formatDigestBody,
  NotificationDigestService,
} from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification-digest.service';
import {
  NotificationPreferenceData,
  NotificationPreferenceService,
} from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification-preference.service';
import { EmailService } from '@postmill-ai/nestjs-libraries/services/email.service';
import { isPlaceholderLoginEmail } from '@postmill-ai/nestjs-libraries/database/prisma/users/email-verification';
import {
  DigestFrequency,
  NotificationCategory,
} from '@postmill-ai/nestjs-libraries/dtos/notifications/notification-preference.dto';

/** Scheduled cadences, plus the one-off sweep for stranded instant rows. */
export type DigestDeliveryFrequency =
  | Extract<DigestFrequency, 'daily' | 'weekly'>
  | 'instant';

export type DigestTarget = {
  userId: string;
  email: string;
  organizationId: string;
  frequency: DigestDeliveryFrequency;
};

@Injectable()
export class DigestActivity {
  private readonly _logger = new Logger(DigestActivity.name);

  constructor(
    private _digestService: NotificationDigestService,
    private _preferenceService: NotificationPreferenceService,
    private _emailService: EmailService,
  ) {}

  async getPendingDigestTargets(
    frequency: DigestDeliveryFrequency
  ): Promise<Omit<DigestTarget, 'frequency'>[]> {
    const rows = await this._preferenceService.getPreferencesByDigestFrequency(
      frequency,
      frequency === 'instant' ? { requirePendingQueue: true } : undefined
    );
    const targets: Omit<DigestTarget, 'frequency'>[] = [];

    for (const row of rows) {
      const organizationIds = await this._digestService.getOrganizationIdsForUser(row.userId);
      for (const organizationId of organizationIds) {
        targets.push({ userId: row.userId, email: row.user.email, organizationId });
      }
    }

    return targets;
  }

  /**
   * Claims and sends every pending digest batch for one target. In production
   * `claimToken` is the stable `digest/send-one` event id, so an Inngest step
   * retry resumes its own in-progress claim instead of treating the dead
   * step's lease as another caller's and returning an empty batch. Loops until
   * no claimable batch remains so rows queued after the staged batch are sent
   * in the same run.
   */
  async sendOneDigest(
    target: DigestTarget,
    claimToken?: string
  ): Promise<{ sent: boolean }> {
    const { userId, email, organizationId, frequency } = target;

    // Enqueue-time eligibility is not authoritative: a queued digest can be
    // drained hours (or days) later. Re-check that the recipient is still an
    // active member of this organization and that they still permit digest
    // email before claiming anything. Queue rows for an organization the user
    // can no longer receive mail for are discarded rather than retained.
    const organizationIds = await this._digestService.getOrganizationIdsForUser(userId);
    if (!organizationIds.includes(organizationId)) {
      await this._digestService.deleteForUser(userId, organizationId);
      return { sent: false };
    }

    const preferences = await this._preferenceService.getPreferences(userId);
    if (!preferences.masters.email) {
      await this._digestService.deleteForUser(userId, organizationId);
      return { sent: false };
    }

    // The frequency may have changed after fan-out. Never send a batch on a
    // schedule the recipient no longer uses; frequency transitions have their
    // own disposition (KAN-1128), so leave the rows untouched here. An instant
    // target exists only to drain rows stranded by a failed transition flush,
    // so the current frequency being instant is the eligibility check.
    if (preferences.digestFrequency !== frequency) {
      return { sent: false };
    }

    let sent = false;
    for (;;) {
      const pending = await this._digestService.claimPendingForUser(
        userId,
        organizationId,
        claimToken
      );
      if (pending.length === 0) {
        break;
      }

      const deliveryId = pending[0].deliveryId;
      const batchClaimToken = pending[0].deliveryClaimToken;
      if (!deliveryId) {
        throw new Error('Claimed digest batch is missing its delivery id');
      }
      if (!batchClaimToken) {
        throw new Error('Claimed digest batch is missing its claim token');
      }

      // Placeholder login addresses (wallet/Farcaster ids without `@` and
      // synthetic `*.login.postmill.local` addresses) can never be mailed. A
      // pre-upgrade replica may still have queued rows for them during a rolling
      // deploy, so treat the batch as permanently undeliverable and delete it
      // instead of letting it block later rows.
      if (isPlaceholderLoginEmail(email)) {
        this._logger.warn(
          `Digest recipient is a placeholder login address (${frequency}); ${pending.length} queued item(s) deleted`
        );
        try {
          await this._digestService.deleteByDeliveryId(deliveryId, batchClaimToken);
        } catch (err) {
          await this._releaseClaimQuietly(deliveryId, batchClaimToken);
          throw err;
        }
        return { sent };
      }

      // Per-category toggles are re-checked after the claim too. Withheld items
      // are deleted with the claimed batch so they cannot resurface if the
      // toggle is re-enabled later.
      const deliverable = pending.filter((item) =>
        this._categoryEmailEnabled(preferences, item.category)
      );

      // Delivery is synchronous inside this Inngest step. A thrown provider
      // error or a skipped send releases the claim while keeping the batch rows,
      // so a retry or the next sweep can take over the same delivery id; a retry
      // after a successful send only finishes cleanup. An undefined send result
      // is permanent (unmailable recipient / missing sender identity) and the
      // batch is deleted instead. The delivery key is also the provider
      // idempotency key.
      const alreadyEnqueued = Boolean(pending[0].deliveryEnqueuedAt);
      let enqueued = false;

      if (!alreadyEnqueued && deliverable.length > 0) {
        const body = formatDigestBody(deliverable);
        const subject = {
          instant: '[Postmill] Notifications digest',
          daily: '[Postmill] Daily digest',
          weekly: '[Postmill] Weekly digest',
        }[frequency];

        let result;
        try {
          result = await this._digestService.withDeliveryClaimLease(
            deliveryId,
            batchClaimToken,
            () =>
              this._emailService.sendEmailSync(
                email,
                subject,
                body,
                undefined,
                undefined,
                `digest_delivery_${deliveryId}`
              )
          );
        } catch (err) {
          await this._releaseClaimQuietly(deliveryId, batchClaimToken);
          throw err;
        }
        if (result?.status !== 'sent') {
          if (result === undefined) {
            // sendEmailSync returns undefined only for a permanently unmailable
            // recipient (e.g. a placeholder login address) or missing sender
            // identity. Retaining the batch would keep it at the head of the
            // queue forever and block later rows, so delete it.
            this._logger.warn(
              `Digest delivery is permanently undeliverable (${frequency}); ${deliverable.length} queued item(s) deleted`
            );
            try {
              await this._digestService.deleteByDeliveryId(deliveryId, batchClaimToken);
            } catch (err) {
              await this._releaseClaimQuietly(deliveryId, batchClaimToken);
              throw err;
            }
            return { sent };
          }
          this._logger.warn(
            `Digest delivery was skipped (${frequency}); ${deliverable.length} queued item(s) left pending`
          );
          await this._releaseClaimQuietly(deliveryId, batchClaimToken);
          break;
        }

        await this._digestService.markDeliveryEnqueued(deliveryId, batchClaimToken);
        enqueued = true;
      }

      try {
        await this._digestService.deleteByDeliveryId(deliveryId, batchClaimToken);
      } catch (err) {
        await this._releaseClaimQuietly(deliveryId, batchClaimToken);
        throw err;
      }
      if (enqueued || alreadyEnqueued) {
        sent = true;
      }
    }
    return { sent };
  }

  private async _releaseClaimQuietly(
    deliveryId: string,
    claimToken: string
  ): Promise<void> {
    try {
      await this._digestService.releaseDeliveryClaim(deliveryId, claimToken);
    } catch (err) {
      this._logger.warn(
        `Failed to release digest delivery claim ${deliveryId}: ${
          (err as Error)?.message ?? err
        }`
      );
    }
  }

  /**
   * Mirrors NotificationService's channel gate: a known category must have its
   * email toggle on; an unknown/legacy category gates on the master only (the
   * caller has already verified the email master is enabled).
   */
  private _categoryEmailEnabled(
    preferences: NotificationPreferenceData,
    category: string
  ): boolean {
    const categoryToggles =
      preferences.categories[category as NotificationCategory];
    if (!categoryToggles) return true;
    return preferences.masters.email && categoryToggles.email;
  }

  async sendPendingDigests(frequency: DigestDeliveryFrequency): Promise<{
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
