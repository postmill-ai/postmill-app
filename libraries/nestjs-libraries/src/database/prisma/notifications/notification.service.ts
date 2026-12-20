import { Injectable, Logger } from '@nestjs/common';
import { SubscriptionTier } from '@prisma/client';
import { normalizeSupportedLanguage } from '@postmill-ai/helpers/translation/languages';
import { getTranslationCatalog } from '@postmill-ai/react/translation/get.translation.catalog';
import { renderSubscriptionCancellationEmail } from '@postmill-ai/nestjs-libraries/emails/subscription-cancellation';
import { NotificationsRepository } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notifications.repository';
import { EmailService } from '@postmill-ai/nestjs-libraries/services/email.service';
// layering: sanctioned leaf-read — OrganizationService depends on NotificationService
// (sendEmail/hasEmailProvider/createOrgAndUser), so routing getTeam through the service
// layer would create a NestJS dependency-injection cycle. Reading the repository directly
// here is a deliberate, behaviour-neutral leaf lookup.
import { OrganizationRepository } from '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.repository';
import { NotificationPreferenceService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification-preference.service';
import type {
  NotificationPreferenceData,
  NotificationPreferenceClient,
} from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification-preference.service';
import { PushNotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/push-notification.service';
import {
  formatDigestBody,
  NotificationDigestService,
} from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification-digest.service';
import { CommsDeliveryService } from '@postmill-ai/nestjs-libraries/comms/comms-delivery.service';
import {
  redactError,
  redactErrorFields,
  redactSecrets,
} from '@postmill-ai/provider-kernel';
import {
  formatReleaseUrlsWithDestinations,
  splitReleaseUrls,
} from '@postmill-ai/helpers/utils/release.urls';
import type { MetricFormat } from '@postmill-ai/nestjs-libraries/integrations/social/analytics.metrics';
import {
  BroadcastNotificationDto,
  ChannelToggles,
  DigestFrequency,
  NotificationCategory,
  UpdateNotificationPreferenceDto,
} from '@postmill-ai/nestjs-libraries/dtos/notifications/notification-preference.dto';
import { escapeHtml } from '@postmill-ai/nestjs-libraries/utils/escape.html';
import { htmlToText } from '@postmill-ai/helpers/utils/html.to.text';
import { isPlaceholderLoginEmail } from '@postmill-ai/nestjs-libraries/database/prisma/users/email-verification';

export interface NotifyOptions {
  orgId: string;
  category: NotificationCategory;
  title: string;
  message: string;
  link?: string;
  metadata?: Record<string, any>;
  // `comms` is the 4th delivery bucket (linked chat apps). Unlike the three
  // preference-gated channels it is gated ONLY by each CommsUserLink row's
  // per-category checkboxes — not by NotificationPreference.
  channels?: Partial<ChannelToggles> & { comms?: boolean };
  digest?: boolean;
  override?: boolean;
  targetUserIds?: string[];
  /**
   * Restrict the shared in-app row to one member. Use when the notice is
   * personal activity (e.g. the caller's own export) rather than an org event.
   * Email/push fan-out still follows `targetUserIds`.
   */
  inAppTargetUserId?: string;
  html?: string;
}

export interface NotifyResult {
  /**
   * True when at least one targeted recipient passed the in-app gate and the
   * shared `Notifications` row was stored. Callers that promise a persistent
   * notice (e.g. a transactional receipt) must check this: `notify` resolves
   * without a row when every recipient has the channel disabled.
   */
  inApp: boolean;
}

@Injectable()
export class NotificationService {
  constructor(
    private _notificationRepository: NotificationsRepository,
    private _emailService: EmailService,
    private _organizationRepository: OrganizationRepository,
    private _preferenceService: NotificationPreferenceService,
    private _pushService: PushNotificationService,
    private _digestService: NotificationDigestService,
    // Provided by the @Global() CommsModule; depends only on comms
    // repositories/services (never on NotificationService) — no DI cycle.
    private _commsDelivery: CommsDeliveryService
  ) {}

  getCommentDigestLastNotifiedAt(orgId: string) {
    return this._organizationRepository.getCommentDigestLastNotifiedAt(orgId);
  }

  getMainPageCount(organizationId: string, userId: string) {
    return this._notificationRepository.getUnreadCount(organizationId, userId);
  }

  /**
   * Dedup probe for repeat-prone system notifications (channel refresh errors):
   * true when this org already has a live notification of `type` for the same
   * integration within the window. Lets callers cap alerts at one per
   * integration per day regardless of how many code paths fire.
   */
  hasRecentForIntegration(
    orgId: string,
    type: NotificationCategory,
    integrationId: string,
    withinMs: number
  ) {
    return this._notificationRepository.hasRecentForIntegration(
      orgId,
      type,
      integrationId,
      withinMs
    );
  }

  getNotificationsPaginated(organizationId: string, userId: string, page: number) {
    return this._notificationRepository.getNotificationsPaginated(
      organizationId,
      userId,
      page
    );
  }

  getNotificationsPaginatedForOrg(organizationId: string, page: number) {
    return this._notificationRepository.getNotificationsPaginatedForOrg(
      organizationId,
      page
    );
  }

  getNotifications(organizationId: string, userId: string) {
    return this._notificationRepository.getNotifications(organizationId, userId);
  }

  async markAsRead(
    notificationId: string,
    userId: string,
    organizationId: string
  ) {
    return this._notificationRepository.markAsRead(
      notificationId,
      userId,
      organizationId
    );
  }

  async markAllAsRead(organizationId: string, userId: string) {
    return this._notificationRepository.markAllAsRead(organizationId, userId);
  }

  async deleteNotification(id: string, organizationId: string, userId: string) {
    return this._notificationRepository.deleteNotification(
      id,
      organizationId,
      userId
    );
  }

  /**
   * Persist notification preferences and keep the digest queue consistent with a
   * frequency transition. This lives on the chokepoint (not the preference
   * service) because flushing a queue sends user-facing email.
   */
  async updatePreferences(
    userId: string,
    body: UpdateNotificationPreferenceDto
  ): Promise<NotificationPreferenceData> {
    // The preference service takes the same per-user advisory lock as digest
    // routing. Its `beforePersist` hook runs after reading the committed
    // frequency and before the upsert, so it observes rows queued by a routing
    // pass that held the lock first. That hook is database-only: the flush that
    // may send email runs in `afterCommit`, outside the lock and the
    // transaction's 5 s timeout.
    let beforeFrequency: DigestFrequency | undefined;
    let committed = false;

    try {
      return await this._preferenceService.updatePreferences(userId, body, {
        beforePersist: async (before, client) => {
          beforeFrequency = before.digestFrequency;
          if (
            body.digestFrequency &&
            body.digestFrequency !== before.digestFrequency
          ) {
            await this._reconcileDigestQueueDatabaseOnly(
              userId,
              before,
              body.digestFrequency,
              client
            );
          }
        },
        afterCommit: async (before, saved) => {
          committed = true;
          if (
            body.digestFrequency === 'instant' &&
            (before.digestFrequency === 'daily' ||
              before.digestFrequency === 'weekly')
          ) {
            // Gate the flush on the committed preferences: an opt-out saved in
            // the same request must withhold/discard queued digest email. Keep
            // the previous cadence for the subject line, matching when the
            // queued rows were scheduled.
            await this._flushPendingDigests(
              userId,
              saved,
              before.digestFrequency
            );
          }
        },
      });
    } catch (error) {
      // #1581's retry story: a failed flush must leave the old frequency and
      // the queued rows behind, so a later attempt can reconcile again. The
      // upsert already committed before `afterCommit` ran, so compensate.
      if (
        committed &&
        beforeFrequency &&
        body.digestFrequency &&
        body.digestFrequency !== beforeFrequency
      ) {
        try {
          await this._preferenceService.restoreDigestFrequency(
            userId,
            body.digestFrequency,
            beforeFrequency
          );
        } catch (restoreError) {
          new Logger(NotificationService.name).error(
            'Failed to restore the digest frequency after a failed queue flush',
            restoreError as Error
          );
        }
      }
      throw error;
    }
  }

  /**
   * Already-queued digest rows must not be stranded or delivered under a stale
   * schedule after a frequency change:
   * - daily/weekly -> instant: flush the pending queue after the write commits.
   * - any -> never: discard it (the user opted out of digest email).
   * - daily <-> weekly: keep it; the newly selected cadence delivers it.
   * - instant/never -> daily/weekly: drop rows left by the old behaviour so
   *   stale content cannot resurface later.
   *
   * The deletes run inside the locked preference transaction. The daily/weekly
   * -> instant flush is deliberately left to `_flushPendingDigests` after the
   * commit, because it calls the email provider and the locked window must stay
   * database-only.
   */
  private async _reconcileDigestQueueDatabaseOnly(
    userId: string,
    before: NotificationPreferenceData,
    to: DigestFrequency,
    client: NotificationPreferenceClient
  ): Promise<void> {
    const from = before.digestFrequency;

    if (to === 'instant') {
      if (from === 'daily' || from === 'weekly') return;
      // A user who was on `never` opted out of the queued content; do not
      // resurface legacy rows when they switch to instant.
      await this._digestService.deleteForUserAcrossOrganizations(userId, client);
      return;
    }

    if (to === 'never' || from === 'instant' || from === 'never') {
      await this._digestService.deleteForUserAcrossOrganizations(userId, client);
    }
  }

  private async _flushPendingDigests(
    userId: string,
    preferences: NotificationPreferenceData,
    cadence: DigestFrequency = preferences.digestFrequency
  ): Promise<void> {
    // Same discard as DigestActivity.sendOneDigest: a disabled email master
    // means the user no longer receives digest mail, so pending rows must not
    // be delivered under the old schedule.
    if (!preferences.masters.email) {
      await this._digestService.deleteForUserAcrossOrganizations(userId);
      return;
    }

    const email = await this._preferenceService.getUserEmail(userId);
    if (!email) return;

    // Placeholder login addresses can never be mailed. Delete any claimed
    // batch (including rows written by an older replica during a rolling
    // deploy) rather than passing it to the provider and retaining it forever.
    const unmailableRecipient = isPlaceholderLoginEmail(email);
    if (unmailableRecipient) {
      new Logger(NotificationService.name).warn(
        'Discarding pending digest batches: recipient address is a placeholder login address'
      );
    }

    const subject = `[Postmill] ${
      cadence === 'weekly' ? 'Weekly' : 'Daily'
    } digest`;
    const organizationIds = await this._digestService.getOrganizationIdsForUser(userId);
    for (const organizationId of organizationIds) {
      // Same claim protocol and drain-time gates as DigestActivity.sendOneDigest.
      // A caller that does not win the claim gets no rows, so an in-flight cron
      // delivery's batch is never sent or deleted from this flush; repeat until
      // no claimable batch is left for this organization.
      for (;;) {
        const pending = await this._digestService.claimPendingForUser(
          userId,
          organizationId
        );
        if (pending.length === 0) break;

        const deliveryId = pending[0].deliveryId;
        const claimToken = pending[0].deliveryClaimToken;
        if (!deliveryId) {
          throw new Error('Claimed digest batch is missing its delivery id');
        }
        if (!claimToken) {
          throw new Error('Claimed digest batch is missing its claim token');
        }

        if (unmailableRecipient) {
          try {
            await this._digestService.deleteByDeliveryId(deliveryId, claimToken);
          } catch (err) {
            await this._releaseDigestClaimQuietly(deliveryId, claimToken);
            throw err;
          }
          continue;
        }

        if (!pending[0].deliveryEnqueuedAt) {
          // Withhold categories whose email toggle is off; they are deleted
          // with the claimed batch, matching the drain-time gate.
          const deliverable = pending.filter((item) =>
            this._channelEnabled(
              preferences,
              item.category as NotificationCategory,
              'email',
              false
            )
          );

          if (deliverable.length > 0) {
            let result;
            try {
              result = await this._digestService.withDeliveryClaimLease(
                deliveryId,
                claimToken,
                () =>
                  this._emailService.sendEmailSync(
                    email,
                    subject,
                    formatDigestBody(deliverable),
                    undefined,
                    undefined,
                    `digest_delivery_${deliveryId}`
                  )
              );
            } catch (err) {
              await this._releaseDigestClaimQuietly(deliveryId, claimToken);
              throw err;
            }
            if (result?.status !== 'sent') {
              if (result === undefined) {
                // sendEmailSync returns undefined only for a permanently
                // unmailable recipient (e.g. a placeholder login address) or
                // missing sender identity. Retaining the batch would keep it
                // at the head of the queue forever and block later rows, so
                // delete it and continue draining the remaining batches.
                try {
                  await this._digestService.deleteByDeliveryId(deliveryId, claimToken);
                } catch (err) {
                  await this._releaseDigestClaimQuietly(deliveryId, claimToken);
                  throw err;
                }
                continue;
              }
              // A skipped send releases the claim while keeping the batch rows
              // for the retry or the next sweep; stop instead of re-claiming the
              // same batch forever.
              await this._releaseDigestClaimQuietly(deliveryId, claimToken);
              break;
            }
            await this._digestService.markDeliveryEnqueued(deliveryId, claimToken);
          }
        }
        try {
          await this._digestService.deleteByDeliveryId(deliveryId, claimToken);
        } catch (err) {
          await this._releaseDigestClaimQuietly(deliveryId, claimToken);
          throw err;
        }
      }
    }
  }

  private async _releaseDigestClaimQuietly(
    deliveryId: string,
    claimToken: string
  ): Promise<void> {
    try {
      await this._digestService.releaseDeliveryClaim(deliveryId, claimToken);
    } catch (err) {
      new Logger(NotificationService.name).warn(
        `Failed to release digest delivery claim ${deliveryId}: ${
          (err as Error)?.message ?? err
        }`
      );
    }
  }

  private _defaultChannels(): ChannelToggles {
    return { email: true, push: true, inApp: true };
  }

  private _channelEnabled(
    prefs: { masters: ChannelToggles; categories: Record<NotificationCategory, ChannelToggles> },
    category: NotificationCategory,
    channel: keyof ChannelToggles,
    override: boolean
  ): boolean {
    if (override) return true;
    const categoryToggles = prefs.categories[category];
    // Unknown/legacy category (e.g. a stale string from before a rename) — gate on the master only.
    if (!categoryToggles) return prefs.masters[channel];
    return prefs.masters[channel] && categoryToggles[channel];
  }

  async notify(options: NotifyOptions): Promise<NotifyResult> {
    const {
      orgId,
      category,
      title: rawTitle,
      message: rawMessage,
      link: rawLink,
      metadata: rawMetadata,
      channels: requestedChannels,
      digest = false,
      override = false,
      targetUserIds,
      inAppTargetUserId,
      html: rawHtml,
    } = options;

    // Defense in depth for provider error fields only: explicit error metadata
    // fields are still redacted. Title/message carry user-authored content
    // (channel names, announcements, comment/digest text, post titles) that
    // must pass through verbatim; failure senders redact provider error detail
    // before composing their message.
    const title = rawTitle;
    const message = rawMessage;
    const link = rawLink;
    const metadata = rawMetadata ? redactErrorFields(rawMetadata) : rawMetadata;
    const html = rawHtml;

    const allowedUserIds = targetUserIds ? new Set(targetUserIds) : null;

    const channels = { ...this._defaultChannels(), comms: true, ...requestedChannels };

    const team = await this._organizationRepository.getTeam(orgId);
    const members = team?.users ?? [];

    // NOTIF-06: skip inactive users and disabled org memberships.
    const activeMembers = members.filter(
      (m) => !m.disabled && m.user.activated !== false
    );

    // NOTIF-10: batch preference defaults lookup for all active members.
    const activeUserIds = activeMembers.map((m) => m.user.id);
    const prefsMap = await this._preferenceService.ensureDefaultsForUsers(
      activeUserIds
    );

    const emailRecipients: { userId: string; email: string }[] = [];
    const pushUserIds: string[] = [];
    const inAppUserIds: string[] = [];

    for (const member of activeMembers) {
      const user = member.user;
      if (allowedUserIds && !allowedUserIds.has(user.id)) continue;
      const prefs = prefsMap[user.id];

      if (
        channels.email &&
        this._channelEnabled(prefs, category, 'email', override) &&
        !isPlaceholderLoginEmail(user.email)
      ) {
        emailRecipients.push({ userId: user.id, email: user.email });
      }

      if (channels.push && this._channelEnabled(prefs, category, 'push', override)) {
        pushUserIds.push(user.id);
      }

      if (channels.inApp && this._channelEnabled(prefs, category, 'inApp', override)) {
        inAppUserIds.push(user.id);
      }
    }

    // NOTIF-12: only create the shared in-app notification row if recipients
    // exist. The recipient rows are the delivery boundary: every in-app list,
    // unread count, read and delete operation is scoped to them, so targeted
    // and preference-gated deliveries never leak to other org members.
    let notification: { id: string } | undefined;
    if (inAppUserIds.length > 0) {
      notification = await this._notificationRepository.createNotification({
        organizationId: orgId,
        targetUserId: inAppTargetUserId,
        type: category,
        title,
        content: message,
        link,
        metadata,
        recipientUserIds: inAppUserIds,
      });
    }

    // Email channel: respect per-user digest frequency for digest-eligible items.
    // The in-app row above is already committed; a throwing email step (lock
    // timeout, transient event/email API error) must not fail notify(), or an
    // Inngest step retry would insert another in-app row for every member.
    // Push and comms already swallow delivery failures the same way.
    if (emailRecipients.length > 0) {
      try {
        if (digest) {
          await this._routeDigestEmails(orgId, category, title, message, emailRecipients, html);
        } else {
          for (const recipient of emailRecipients) {
            await this._sendNotificationEmail(recipient.email, title, message, html);
          }
        }
      } catch (error) {
        new Logger(NotificationService.name).error(
          `Failed to deliver notification email for org ${orgId} (${category})`,
          error as Error
        );
      }
    }

    // Push channel.
    if (pushUserIds.length > 0) {
      for (const userId of pushUserIds) {
        await this._pushService.sendPushNotification(userId, {
          title,
          body: message,
          data: metadata ? this._stringifyData(metadata) : undefined,
        });
      }
    }

    // Comms channel (linked chat apps). Per-user gating happens inside the
    // delivery service against each link row's category checkboxes —
    // NotificationPreference deliberately plays no part. Never throws.
    if (channels.comms) {
      const commsUserIds = activeMembers
        .map((m) => m.user.id)
        .filter((id) => !allowedUserIds || allowedUserIds.has(id));
      if (commsUserIds.length > 0) {
        await this._commsDelivery.sendToUsers(
          orgId,
          commsUserIds,
          category,
          { title, message, link },
          override
        );
      }
    }

    return { inApp: Boolean(notification) };
  }

  /**
   * Broadcast an announcement to the org, applying optional per-user and per-role filters.
   * A-06: the target filtering lives here so callers (e.g. AdminNotificationsController)
   * only need to pass the DTO.
   */
  async broadcast(
    orgId: string,
    body: BroadcastNotificationDto
  ): Promise<{ success: boolean; sentTo: number }> {
    const team = await this._organizationRepository.getTeam(orgId);
    const members = team?.users ?? [];

    const allMemberIds = new Set(members.map((m) => m.user.id));
    let targetUserIds = allMemberIds;

    if (body.targetUserIds && body.targetUserIds.length > 0) {
      targetUserIds = new Set(
        Array.from(targetUserIds).filter((id) => body.targetUserIds!.includes(id))
      );
    }

    if (body.targetRoles && body.targetRoles.length > 0) {
      const roleKeys = new Set(body.targetRoles);
      targetUserIds = new Set(
        members
          .filter(
            (m) =>
              targetUserIds.has(m.user.id) && m.roleRef && roleKeys.has(m.roleRef.key)
          )
          .map((m) => m.user.id)
      );
    }

    await this.notify({
      orgId,
      category: 'announcements',
      title: body.title,
      message: body.message,
      channels: body.channels ?? { email: true, push: false, inApp: true },
      override: true,
      targetUserIds: Array.from(targetUserIds),
      // Preserve the sender's chosen presentation type with the announcement row;
      // `type` on the row itself is the notification category.
      metadata: body.type ? { broadcastType: body.type } : undefined,
    });

    return { success: true, sentTo: targetUserIds.size };
  }

  private async _routeDigestEmails(
    orgId: string,
    category: NotificationCategory,
    title: string,
    message: string,
    recipients: { userId: string; email: string }[],
    html?: string
  ): Promise<void> {
    // Without a configured email provider there is no way to deliver a digest
    // (or an instant email). Queuing rows would only strand them at the head of
    // the user's digest queue, blocking later rows if mail is configured later.
    if (!this.hasEmailProvider()) return;

    // Placeholder login addresses (wallet/Farcaster ids with no `@`, and the
    // synthetic `@<provider>.login.postmill.local` addresses) can never be
    // mailed. Never enqueue or attempt an immediate send for them.
    const mailableRecipients = recipients.filter(
      (recipient) => !isPlaceholderLoginEmail(recipient.email)
    );
    if (mailableRecipients.length === 0) return;

    const instantRecipients: string[] = [];

    // Read the frequency and enqueue under the same per-user advisory lock as
    // preference saves. A frequency change cannot commit between those two
    // steps; if it lands first we see the new frequency, and if it lands after
    // it reconciles the row we just queued (daily/weekly → instant flushes it,
    // → never discards it). Instant sends happen after the lock so the
    // transaction never wraps provider I/O.
    await this._preferenceService.withUserLocks(
      mailableRecipients.map((r) => r.userId),
      async (client) => {
        // Both the frequency read and the queue insert run on the transaction
        // client that holds the lock, so a routing pass never borrows a second
        // pooled connection while it waits.
        const frequencies = await this._preferenceService.getDigestFrequencies(
          mailableRecipients.map((r) => r.userId),
          client
        );
        const queuedRecipients: string[] = [];

        for (const recipient of mailableRecipients) {
          const frequency = frequencies[recipient.userId] ?? 'instant';
          if (frequency === 'never') continue;
          if (frequency === 'instant') {
            instantRecipients.push(recipient.email);
          } else {
            queuedRecipients.push(recipient.userId);
          }
        }

        if (queuedRecipients.length > 0) {
          await this._digestService.enqueueMany(
            queuedRecipients,
            orgId,
            {
              title,
              message,
              html,
              category,
            },
            client
          );
        }
      }
    );

    for (const to of instantRecipients) {
      await this._sendNotificationEmail(to, title, message, html);
    }
  }

  private _stringifyData(data: Record<string, any>): Record<string, string> {
    return Object.entries(data).reduce((acc, [key, value]) => {
      acc[key] = typeof value === 'string' ? value : JSON.stringify(value);
      return acc;
    }, {} as Record<string, string>);
  }

  async sendEmail(to: string, subject: string, html: string, replyTo?: string) {
    await this._emailService.sendEmail(to, subject, html, 'top', replyTo);
  }

  // NOTIF-01 / KAN-1401: `message` is plain text that becomes the email's HTML
  // body, so escape it at this single choke point — every notification sender
  // funnels through here. A caller-built `html` payload is trusted markup and
  // already escaped by its builder, so it is used verbatim. The title stays raw:
  // EmailService escapes it where it becomes the `<h1>` heading and uses it
  // verbatim as the plain-text subject/header. In-app, push, and comms get the
  // raw title/message and are not escaped here.
  private async _sendNotificationEmail(
    to: string,
    title: string,
    message: string,
    html?: string
  ) {
    await this.sendEmail(to, title, html ?? escapeHtml(message));
  }

  async sendCampaignEmail(
    to: string,
    campaignId: string,
    content: {
      subject: string;
      html: string;
      text: string;
      notificationPreferences: { before: string; link: string; after: string };
    }
  ) {
    return this._emailService.sendEmailSync(
      to,
      content.subject,
      content.html,
      undefined,
      {
        campaignId,
        text: content.text,
        notificationPreferences: content.notificationPreferences,
      }
    );
  }

  // Convenience senders.
  /**
   * A finished Files/media upload is personal activity, not an organization
   * event: the row is scoped to the uploader and points at the destination
   * folder. In-app only — an upload must not email or push the team.
   */
  async notifyUploadComplete(params: {
    orgId: string;
    userId: string;
    folderName: string | null;
    link: string;
    fileCount: number;
  }) {
    const { orgId, userId, folderName, link, fileCount } = params;
    // Folder names are user content rendered through SafeContent; escape them
    // before they become notification markup (NOTIF-01).
    const destination = this._escapeHtml(folderName ?? 'All Files');
    const message =
      fileCount === 1
        ? `1 file uploaded to "${destination}"`
        : `${fileCount} files uploaded to "${destination}"`;

    await this.notify({
      orgId,
      category: 'media',
      title: 'Upload complete',
      message,
      link,
      metadata: { folderName, fileCount },
      targetUserIds: [userId],
      inAppTargetUserId: userId,
      channels: { email: false, push: false, inApp: true, comms: false },
    });
  }

  async notifyPostPublishFailure(
    orgId: string,
    integrationName: string,
    postId: string,
    subStep?: string,
    errMessage?: string
  ) {
    const safeErrMessage = errMessage
      ? redactError(errMessage, 500)
      : errMessage;
    const subject = subStep
      ? `Post published with ${subStep} failure`
      : 'Post publish failure';
    const baseMessage = subStep
      ? `Your post on ${integrationName} was published, but the "${subStep}" step failed.`
      : `Your post on ${integrationName} could not be published.`;
    const detail = safeErrMessage
      ? ` ${safeErrMessage}`
      : ' Please review the error details.';
    await this.notify({
      orgId,
      category: 'post_failed',
      title: subject,
      message: `${baseMessage}${detail}`,
      metadata: { postId, integrationName, subStep, errMessage: safeErrMessage },
      channels: { email: true, push: true, inApp: true },
    });
  }

  async notifyPostPublishOutcomeUnknown(
    orgId: string,
    integrationName: string,
    postId: string,
    errMessage?: string,
    releaseURL?: string
  ) {
    const safeErrMessage = errMessage
      ? redactError(errMessage, 500)
      : errMessage;
    const releaseUrls = splitReleaseUrls(releaseURL);
    const resolvedSummary = formatReleaseUrlsWithDestinations(releaseURL);
    const resolvedAlreadyMentioned =
      releaseUrls.length > 0 &&
      releaseUrls.every((url) => (safeErrMessage || '').includes(url));
    const resolvedSentence =
      resolvedSummary && !resolvedAlreadyMentioned
        ? ` Already published: ${resolvedSummary}.`
        : '';
    const detail = safeErrMessage ? ` ${safeErrMessage}` : '';
    const baseMessage = releaseUrls.length
      ? `The publish outcome for your post on ${integrationName} is unknown for at least one destination.${resolvedSentence} ` +
        `Verify the channel to confirm whether the remaining destination was published before you retry or reschedule it.`
      : `The publish outcome for your post on ${integrationName} is unknown. ` +
        `Verify the channel to confirm whether it was published before you retry or reschedule it.`;
    await this.notify({
      orgId,
      category: 'post_failed',
      title: 'Post publish status needs verification',
      message: `${baseMessage}${detail}`,
      ...(releaseUrls[0] ? { link: releaseUrls[0] } : {}),
      metadata: {
        postId,
        integrationName,
        errMessage: safeErrMessage,
        ...(releaseUrls.length
          ? { releaseURL, releaseURLs: releaseUrls }
          : {}),
      },
      channels: { email: true, push: true, inApp: true },
    });
  }

  async notifyPostPublished(
    orgId: string,
    integrationName: string,
    releaseURL: string,
    postId: string
  ) {
    const title = `Your post has been published on ${integrationName}`;
    // Multi-destination providers (Reddit, Lemmy, Farcaster) store one
    // comma-joined releaseURL. The in-app link must be a single URL, so point
    // it at the first destination while the message lists all of them.
    // splitReleaseUrls also drops empty/non-http(s) values (e.g. Reddit's
    // websocket timeout), so never render a dangling "at " or link to an empty
    // URL.
    const releaseUrls = splitReleaseUrls(releaseURL);
    const message = releaseUrls.length
      ? `Your post has been published on ${integrationName} at ${releaseUrls.join(', ')}`
      : `Your post has been published on ${integrationName}`;
    await this.notify({
      orgId,
      category: 'post_published',
      title,
      message,
      link: releaseUrls[0],
      metadata: {
        postId,
        integrationName,
        releaseURL,
        releaseURLs: releaseUrls,
      },
      channels: { email: true, push: false, inApp: true },
      digest: true,
    });
  }

  /**
   * The recurring-series date was committed but the replacement publish dispatch
   * failed, so the series was re-held. Record an in-app notice: the reschedule
   * request's error toast is transient, and the series needs a visible recovery
   * path. Email/push/comms are off because this is not a publish failure.
   *
   * The link opens the calendar's held-posts list (`?held=1`). A re-held series
   * keeps its PUBLISHED state, so it cannot be dragged or edited on the calendar
   * itself — the held list is the only surface that can reschedule it.
   */
  async notifyPostRescheduleFailure(orgId: string, postId: string) {
    await this.notify({
      orgId,
      category: 'post_failed',
      title: 'A recurring series could not be rescheduled',
      message:
        'The new date was saved, but the recurring series could not be restarted. It is on hold — open Held posts on the calendar and choose a new date.',
      link: '/posts?held=1',
      metadata: { postId },
      channels: { email: false, push: false, inApp: true, comms: false },
    });
  }

  async notifyChannelError(
    orgId: string,
    integrationName: string,
    providerIdentifier: string,
    reason: 'refresh' | 'disabled',
    postId?: string
  ) {
    const title = `We couldn't post to ${providerIdentifier} for ${integrationName}`;
    const message =
      reason === 'refresh'
        ? `We couldn't post to ${providerIdentifier} for ${integrationName} because you need to reconnect it. Please enable it and try again.`
        : `We couldn't post to ${providerIdentifier} for ${integrationName} because it's disabled. Please enable it and try again.`;
    await this.notify({
      orgId,
      category: 'channels',
      title,
      message,
      metadata: { integrationName, providerIdentifier, reason, postId },
      channels: { email: true, push: true, inApp: true },
    });
  }

  async notifyFirstCommentUnsupported(
    orgId: string,
    integrationName: string,
    postId: string
  ) {
    const title = `First comment is not supported on ${integrationName}`;
    const message = `The post was published successfully, but ${integrationName} does not support first comments. Please add the comment manually if the platform allows it.`;
    await this.notify({
      orgId,
      category: 'post_published',
      title,
      message,
      metadata: { integrationName, postId },
      channels: { email: true, push: false, inApp: true },
    });
  }

  async notifyFirstCommentFailed(
    orgId: string,
    integrationName: string,
    postId: string
  ) {
    const title = `First comment could not be posted on ${integrationName}`;
    const message = `The post was published successfully, but the first comment could not be posted on ${integrationName}. Please add the comment manually.`;
    await this.notify({
      orgId,
      category: 'post_published',
      title,
      message,
      metadata: { integrationName, postId },
      channels: { email: true, push: false, inApp: true },
    });
  }

  async notifySubscriptionCancellation(
    orgId: string,
    plan: SubscriptionTier,
    cancelAt: Date
  ) {
    const team = await this._organizationRepository.getTeam(orgId);
    const owners = (team?.users ?? []).filter(
      (member) =>
        member.roleRef?.key === 'owner' &&
        member.roleRef.isSystem &&
        !member.disabled &&
        member.user.activated !== false
    );
    const frontendUrl = (process.env.FRONTEND_URL || '').replace(/\/$/, '');

    await Promise.all(
      owners.map(async (owner) => {
        const language =
          normalizeSupportedLanguage(owner.user.profile?.preferredLanguage) || 'en';
        const catalog = await getTranslationCatalog(language);
        const translate: Parameters<typeof renderSubscriptionCancellationEmail>[0]['t'] = (
          key,
          fallback,
          options = {}
        ) => Object.entries(options).reduce(
          (text, [name, value]) => text.replaceAll(`{{${name}}}`, value),
          catalog[key] || fallback
        );
        const email = renderSubscriptionCancellationEmail({
          t: translate,
          language,
          plan,
          cancelAt,
          timezone: owner.user.profile?.timezone,
          manageUrl: `${frontendUrl}/settings/subscription`,
          feedbackUrl: `${frontendUrl}/settings/subscription?cancellationFeedback=1`,
        });
        await this.notify({
          orgId,
          category: 'budget',
          title: email.subject,
          // `message` is the plain-text fallback; `html` is the trusted,
          // already-escaped transactional body used for the email itself.
          message: htmlToText(email.html),
          html: email.html,
          link: `${frontendUrl}/settings/subscription`,
          targetUserIds: [owner.user.id],
          channels: { email: true, push: false, inApp: false, comms: false },
          override: true,
        });
      })
    );
  }

  /**
   * A synchronous generation endpoint saved its output to Files. The caller's
   * request may already be gone (the panel unmounted or the tab navigated
   * away), so this in-app row is the only durable proof that the paid image
   * landed. It links straight to the file, so `/files?fileId=<id>` opens the
   * exact preview instead of a generic library landing.
   */
  async notifyGeneratedImageSaved(
    orgId: string,
    userId: string,
    file: { id: string; name: string; path?: string }
  ) {
    await this.notify({
      orgId,
      category: 'media',
      title: 'Your generated image is ready',
      message: `${file.name} was saved to Files.`,
      link: `/files?fileId=${encodeURIComponent(file.id)}`,
      metadata: {
        fileId: file.id,
        name: file.name,
        path: file.path,
        source: 'generated-image',
      },
      targetUserIds: [userId],
      inAppTargetUserId: userId,
      channels: { email: false, push: false, inApp: true, comms: false },
    });
  }

  /**
   * A microphone voiceover recording was uploaded to Files. The Designer may
   * already be gone (navigated away or switched designs) before the upload
   * completes, so its toast is suppressed; record an uploader-addressed,
   * in-app-only notice mirroring the synchronous TTS voiceover notice.
   */
  async notifyRecordedVoiceoverSaved(
    orgId: string,
    userId: string,
    file: { id: string; name?: string; path?: string }
  ) {
    await this.notify({
      orgId,
      category: 'media',
      title: 'Recorded voiceover saved to Files',
      message: 'Your recorded voiceover is saved in Files.',
      link: '/files',
      metadata: {
        fileId: file.id,
        ...(file.name ? { name: file.name } : {}),
        ...(file.path ? { path: file.path } : {}),
        operation: 'voiceover-recording',
      },
      targetUserIds: [userId],
      inAppTargetUserId: userId,
      channels: { email: false, push: false, inApp: true, comms: false },
    });
  }

  async notifyMediaProviderQuota(orgId: string, provider: string) {
    const team = await this._organizationRepository.getTeam(orgId);
    const ownerIds = (team?.users ?? [])
      .filter(
        (member) =>
          member.roleRef?.key === 'owner' &&
          member.roleRef.isSystem &&
          !member.disabled &&
          member.user.activated !== false
      )
      .map((member) => member.user.id);
    if (ownerIds.length === 0) return;

    const message = `${provider} reported that its quota or billing limit was reached. Review the provider plan or credentials in AI media settings before retrying.`;
    // Each owner gets their own row so the notice stays owner-only and each
    // owner's read/delete state is independent.
    for (const ownerId of ownerIds) {
      await this.notify({
        orgId,
        category: 'media',
        title: 'Media provider quota reached',
        message,
        link: '/settings/content/ai-media',
        metadata: { provider, reason: 'quota' },
        targetUserIds: [ownerId],
        inAppTargetUserId: ownerId,
        channels: { email: true, push: false, inApp: true, comms: false },
      });
    }
  }

  /**
   * A Designer static export finished after its dialog closed. The files are
   * already in the Files library, but the dialog can no longer show its
   * results list, so leave the initiator a persistent in-app notice (the
   * frontend also shows an immediate toast with a Files link).
   *
   * The row is addressed to the caller (`inAppTargetUserId`) rather than the
   * whole organization, because this is the caller's own activity.
   */
  async notifyDesignerExportCompleted(
    orgId: string,
    userId: string,
    count: number
  ) {
    const noun = count === 1 ? 'file' : 'files';
    await this.notify({
      orgId,
      category: 'media',
      title: 'Designer export finished',
      message: `${count} exported ${noun} finished saving to Files after the export dialog closed.`,
      link: '/files',
      metadata: { count, source: 'designer-export' },
      targetUserIds: [userId],
      inAppTargetUserId: userId,
      channels: { email: false, push: false, inApp: true, comms: false },
    });
  }

  /**
   * A Magic Grab run was billed by the inpainting provider, but the
   * reconstructed background could not be filed. The object is discarded, so
   * this in-app row is the only durable record the requester gets. Callers
   * treat it as best-effort and still surface the original save error.
   */
  async notifyMagicGrabBackgroundNotSaved(
    orgId: string,
    userId: string,
    reason: 'storage-quota' | 'save-failed'
  ) {
    const overQuota = reason === 'storage-quota';
    const title = overQuota
      ? 'Magic Grab background not saved — storage is full'
      : 'Magic Grab background not saved';
    const message = overQuota
      ? 'The background was reconstructed and billed, but it could not be saved because this organization has reached its hosted storage limit. Free up space or buy more storage, then run Magic Grab again.'
      : 'The background was reconstructed and billed, but saving it to Files failed, so nothing was kept. Run Magic Grab again when storage is available.';
    await this.notify({
      orgId,
      category: 'media',
      title,
      message,
      link: overQuota ? '/billing' : '/files',
      metadata: { reason, requestedBy: userId },
      targetUserIds: [userId],
      inAppTargetUserId: userId,
      channels: { email: false, push: false, inApp: true, comms: false },
    });
  }

  /**
   * A synchronous generation route was billed by the provider, but the result
   * could not be filed: the organization was over its hosted storage cap, the
   * provider result could not be downloaded, or the save itself failed. The
   * output is discarded, so this in-app row is the only durable record the
   * requester gets — it explains that the generation was paid for and how to
   * retry. Callers treat it as best-effort.
   */
  async notifyGeneratedImageNotSaved(
    orgId: string,
    userId: string,
    reason: 'storage-quota' | 'download-failed' | 'save-failed'
  ) {
    const overQuota = reason === 'storage-quota';
    const downloadFailed = reason === 'download-failed';
    const title = overQuota
      ? 'Generated image not saved — storage is full'
      : 'Generated image not saved';
    const message = overQuota
      ? 'Your image was generated and billed, but it could not be saved because this organization has reached its hosted storage limit. Free up space or buy more storage, then generate again.'
      : downloadFailed
        ? 'Your image was generated and billed, but the provider result could not be downloaded, so nothing was kept. Generate again to retry.'
        : 'Your image was generated and billed, but saving it to Files failed, so nothing was kept. Generate again when storage is available.';
    await this.notify({
      orgId,
      category: 'media',
      title,
      message,
      link: overQuota ? '/billing' : '/files',
      metadata: { reason, requestedBy: userId },
      targetUserIds: [userId],
      inAppTargetUserId: userId,
      channels: { email: false, push: false, inApp: true, comms: false },
    });
  }

  /**
   * Durable record of a /files/save-media failure.
   *
   * Two callers share this sender:
   * - the backend files controller reports a single refused save after it has
   *   already produced and paid for the artifact (params carry fileName/path);
   * - the uploader reports client-observed failures the server never saw (a
   *   billing 402, a dropped connection, an unreadable body) via params.files.
   * Both are in-app `media` notices addressed to the requester; email, push
   * and comms are off because this is library state, not a campaign.
   */
  async notifyMediaSaveFailed(params: {
    orgId: string;
    userId?: string;
    files?: string[];
    total?: number;
    status?: number;
    fileName?: string;
    path?: string;
    detail?: string;
    removed?: boolean;
    /** Whether the reported path itself was removed while another untracked
     * path remains (for example a cross-provider copy cleanup failure). */
    sourcePathRemoved?: boolean;
    /** Other saved objects still in storage despite best-effort cleanup, such
     * as a cross-provider copy whose destination removal failed. */
    remainingPaths?: string[];
    /** A concurrent save attempt already committed the row, but this retry's
     * duplicate cross-provider copy remains in storage. */
    duplicateCopy?: boolean;
  }): Promise<void> {
    if (Array.isArray(params.files)) {
      if (params.files.length === 0) return;
      const total = Math.max(
        params.total ?? params.files.length,
        params.files.length
      );
      const visible = params.files
        .slice(0, 3)
        // Escape markup and defuse URL schemes: the notification list linkifies
        // bare URLs, and a file name must never turn into a clickable phish.
        .map((name) => this._escapeHtml(name).replace(/:\/\//g, '&#58;//'))
        .join(', ');
      const files = total > 3 ? `${visible} +${total - 3}` : visible;
      await this.notify({
        orgId: params.orgId,
        category: 'media',
        title: 'Files were not added to your media library',
        message: `These files were uploaded but could not be added to your media library: ${files}. Re-upload them if you still need them in Files.`,
        link: '/files',
        metadata: {
          source: 'save-media',
          files: params.files,
          total,
          ...(params.status !== undefined ? { status: params.status } : {}),
        },
        targetUserIds: params.userId ? [params.userId] : undefined,
        inAppTargetUserId: params.userId,
        channels: { email: false, push: false, inApp: true, comms: false },
      });
      return;
    }

    const { orgId, userId, status } = params;
    const fileName = (params.fileName || 'file').slice(0, 255);
    const path = (params.path || '').slice(0, 1024);
    const remainingPaths = [
      ...new Set(
        (params.remainingPaths ?? [])
          .map((value) => (value || '').trim().slice(0, 1024))
          .filter((value) => value.length > 0)
      ),
    ];

    if (params.duplicateCopy) {
      const remaining =
        remainingPaths.length > 0 ? remainingPaths : path ? [path] : [];
      const duplicatePath = path || remaining[0] || '';
      await this.notify({
        orgId,
        category: 'media',
        title: 'A duplicate upload copy was not removed',
        message:
          `"${fileName}" was saved, but a duplicate copy from a concurrent save could not be removed from storage.` +
          (remaining.length > 0
            ? ` The duplicate copy remains in storage at ${remaining.join(', ')}.`
            : ''),
        link: '/files',
        metadata: {
          fileName,
          path: duplicatePath,
          reason: 'save-media-duplicate',
          ...(status === undefined ? {} : { status }),
          ...(remaining.length > 0 ? { remainingPaths: remaining } : {}),
        },
        targetUserIds: userId ? [userId] : undefined,
        inAppTargetUserId: userId,
        channels: { email: false, push: false, inApp: true, comms: false },
      });
      return;
    }

    const detail = redactSecrets(
      params.detail || 'the save request was refused'
    ).slice(0, 300);
    const otherRemaining = remainingPaths.filter((value) => value !== path);
    // If cleanup of the reported path itself is also listed as remaining, the
    // notice must not claim it was removed.
    const sourceRemoved =
      Boolean(params.sourcePathRemoved ?? params.removed) &&
      !remainingPaths.includes(path);
    const overallRemoved = sourceRemoved && remainingPaths.length === 0;
    const copiedRemains =
      otherRemaining.length === 0
        ? ''
        : otherRemaining.length === 1
          ? ` The copied destination object remains in storage at ${otherRemaining[0]}.`
          : ` The copied destination objects remain in storage at ${otherRemaining.join(', ')}.`;

    await this.notify({
      orgId,
      category: 'media',
      title: 'A finished upload was not added to Files',
      message: sourceRemoved
        ? `"${fileName}" finished uploading but could not be added to your media library (${detail}). The unsaved object at ${path} was removed from storage.${copiedRemains}`
        : `"${fileName}" finished uploading but could not be added to your media library (${detail}). The finished file remains in storage at ${path}.${copiedRemains}`,
      link: '/files',
      metadata: {
        fileName,
        path,
        reason: 'save-media',
        ...(status === undefined ? {} : { status }),
        ...(overallRemoved ? { removed: true } : {}),
        ...(remainingPaths.length > 0 ? { remainingPaths } : {}),
      },
      targetUserIds: userId ? [userId] : undefined,
      inAppTargetUserId: userId,
      channels: { email: false, push: false, inApp: true, comms: false },
    });
  }

  /**
   * Durable per-user receipt for a failed or partially failed
   * `POST /files/bulk/save`. Row writes are independent, so some rows may have
   * committed while siblings were refused, and refused exports may still sit
   * untracked in storage when best-effort cleanup could not remove them. Name
   * both the saved rows and every refused export with its cleanup outcome so
   * the caller does not have to inspect Files and storage by hand.
   */
  async notifyMediaBulkSaveFailed(params: {
    orgId: string;
    userId?: string;
    saved?: string[];
    refused: Array<{
      name?: string;
      path?: string;
      removed?: boolean;
      /** Every untracked path left behind when more than one remains. */
      remainingPaths?: string[];
    }>;
    status?: number;
    detail?: string;
  }): Promise<void> {
    const saved = (params.saved ?? [])
      .filter(
        (name): name is string =>
          typeof name === 'string' && name.trim().length > 0
      )
      .map((name) => name.slice(0, 255));
    const refused = (params.refused ?? [])
      .map((item) => {
        const removed = Boolean(item.removed);
        const remainingPaths = removed
          ? []
          : (item.remainingPaths ?? [])
              .filter(
                (part): part is string =>
                  typeof part === 'string' && part.trim().length > 0
              )
              .map((part) => part.slice(0, 1024));
        const path = (item.path || remainingPaths[0] || '').slice(0, 1024);
        return {
          name: (item.name || 'file').slice(0, 255),
          path,
          removed,
          ...(remainingPaths.length > 1 ? { remainingPaths } : {}),
        };
      })
      .filter((item) => Boolean(item.name || item.path));
    if (saved.length === 0 && refused.length === 0) return;

    // Escape markup and defuse URL schemes: the notification list linkifies
    // bare URLs, and a file name or path must never become a clickable phish.
    const escape = (value: string) =>
      this._escapeHtml(value).replace(/:\/\//g, '&#58;//');
    const formatNames = (names: string[]) => {
      const visible = names.slice(0, 3).map(escape).join(', ');
      return names.length > 3 ? `${visible} +${names.length - 3}` : visible;
    };
    const formatRefused = () => {
      const visible = refused
        .slice(0, 3)
        .map((item) => {
          const label = `"${escape(item.name)}"`;
          if (item.removed) {
            return `${label} (removed from storage)`;
          }
          const remaining =
            item.remainingPaths && item.remainingPaths.length > 0
              ? item.remainingPaths
              : item.path
                ? [item.path]
                : [];
          return remaining.length > 0
            ? `${label} (remains in storage at ${remaining.map(escape).join(', ')})`
            : `${label} (could not be removed from storage)`;
        })
        .join('; ');
      return refused.length > 3
        ? `${visible}; +${refused.length - 3} more`
        : visible;
    };
    const detail = redactSecrets((params.detail || '').trim()).slice(0, 300);
    const reason = detail ? ` (${escape(detail)})` : '';
    const savedClause =
      saved.length > 0 ? `Saved to Files: ${formatNames(saved)}.` : '';
    const refusedClause =
      refused.length === 0
        ? ''
        : refused.length === 1
          ? `A file was uploaded but could not be added to your media library${reason}: ${formatRefused()}.`
          : `These files were uploaded but could not be added to your media library${reason}: ${formatRefused()}.`;
    const title =
      saved.length > 0 && refused.length > 0
        ? 'Some files were not added to Files'
        : refused.length > 0
          ? 'Files were not added to your media library'
          : 'Files were added to your media library';
    const message = [savedClause, refusedClause]
      .filter((part) => part.length > 0)
      .join(' ');

    await this.notify({
      orgId: params.orgId,
      category: 'media',
      title,
      message,
      link: '/files',
      metadata: {
        source: 'save-media',
        outcome: refused.length > 0 ? 'bulk-save-failed' : 'saved',
        saved,
        refused,
        ...(params.status === undefined ? {} : { status: params.status }),
        ...(detail ? { detail } : {}),
      },
      targetUserIds: params.userId ? [params.userId] : undefined,
      inAppTargetUserId: params.userId,
      channels: { email: false, push: false, inApp: true, comms: false },
    });
  }

  /**
   * A Transloadit batch persisted some of its artifacts even though a sibling
   * save request failed. The uploader's warning toast is transient and the
   * composer may already have closed, so record the saved rows as a durable
   * in-app notice. Email/push/comms stay off: this is a library-state notice,
   * not a campaign.
   */
  async notifyMediaSaved(params: {
    orgId: string;
    userId: string;
    files: string[];
    total?: number;
  }) {
    if (params.files.length === 0) return;

    const total = Math.max(params.total ?? params.files.length, params.files.length);
    const visible = params.files
      .slice(0, 3)
      // Escape markup and defuse URL schemes: the notification list linkifies
      // bare URLs, and a file name must never turn into a clickable phish.
      .map((name) => this._escapeHtml(name).replace(/:\/\//g, '&#58;//'))
      .join(', ');
    const files = total > 3 ? `${visible} +${total - 3}` : visible;

    await this.notify({
      orgId: params.orgId,
      category: 'media',
      title: 'Files were added to your media library',
      message: `These uploads were saved to Files: ${files}. Another file in the same upload could not be saved.`,
      link: '/files',
      metadata: {
        source: 'save-media',
        outcome: 'saved',
        files: params.files,
        total,
      },
      targetUserIds: [params.userId],
      inAppTargetUserId: params.userId,
      channels: { email: false, push: false, inApp: true, comms: false },
    });
  }

  /**
   * Durable receipt for a paid export that could not be copied into the folder
   * the user selected and was filed at its owning storage root instead. The
   * uploader also shows an immediate warning, but this in-app row survives a
   * reload, a later toast, or leaving the Files page.
   */
  async notifyMediaSaveFallback(params: {
    orgId: string;
    userId: string;
    names: string[];
    folderId?: string | null;
  }): Promise<void> {
    const names = params.names.filter((name) => name && name.trim());
    if (names.length === 0) return;
    const shown = names.slice(0, 3).map((name) => `"${name}"`).join(', ');
    const remaining = names.length - 3;
    const subject =
      names.length === 1
        ? 'File saved outside the selected folder'
        : 'Files saved outside the selected folder';
    await this.notify({
      orgId: params.orgId,
      category: 'media',
      title: subject,
      message: `${shown}${remaining > 0 ? ` and ${remaining} more` : ''} could not be copied into the selected folder, so ${names.length === 1 ? 'it was' : 'they were'} saved at the storage root instead. Find ${names.length === 1 ? 'it' : 'them'} in Files.`,
      link: '/files',
      metadata: {
        reason: 'cross-provider-copy-failed',
        folderId: params.folderId ?? null,
        count: names.length,
      },
      targetUserIds: [params.userId],
      inAppTargetUserId: params.userId,
      channels: { email: false, push: false, inApp: true, comms: false },
    });
  }

  /**
   * The agent chat/MCP generator saves paid generated pictures to Files. Leave
   * the requesting member one durable in-app notice linking to the first saved
   * file so the pictures are not discoverable only by browsing Files manually.
   */
  async notifyGeneratedPicturesSaved(
    orgId: string,
    userId: string,
    files: { id: string; name?: string }[]
  ) {
    if (!files.length) return;
    const count = files.length;
    const first = files[0];
    await this.notify({
      orgId,
      category: 'media',
      title: count === 1 ? 'Generated picture ready' : 'Generated pictures ready',
      message:
        count === 1
          ? `Your generated picture "${first.name || 'picture'}" was saved to Files.`
          : `${count} generated pictures for your post were saved to Files.`,
      link: `/files?highlight=${encodeURIComponent(first.id)}`,
      metadata: {
        fileIds: files.map((file) => file.id),
        operation: 'generator',
      },
      targetUserIds: [userId],
      inAppTargetUserId: userId,
      channels: { email: false, push: false, inApp: true, comms: false },
    });
  }

  async notifyBudgetThreshold(orgId: string, scope: string, usagePct: number, provider?: string) {
    const providerLabel = provider ? `provider "${provider}"` : 'your AI budget';
    const title = `AI budget alert: ${usagePct.toFixed(0)}% used`;
    const message = `Your AI budget for ${providerLabel}${scope ? ` (${scope})` : ''} has reached ${usagePct.toFixed(0)}% of the cap. Review your usage in AI settings.`;
    await this.notify({
      orgId,
      category: 'budget',
      title,
      message,
      metadata: { scope, usagePct, provider },
      channels: { email: true, push: false, inApp: true },
    });
  }

  async notifyAnalyticsAnomaly(params: {
    orgId: string;
    integrationName: string;
    metric: string;
    // R4.5: the canonical metric KEY (e.g. `unique_impressions`) for the deep
    // link — distinct from `metric`, which is the human display label.
    metricKey: string;
    direction: 'spike' | 'drop';
    value: number;
    baseline: number;
    deviation: number;
    integrationId: string;
    topPostTitle?: string;
    rule?: {
      comparator: string;
      threshold: number;
      direction: string;
      value: number;
      baseline: number;
      deviation: number;
    };
  }) {
    const {
      orgId,
      integrationName,
      metric,
      metricKey,
      direction,
      value,
      baseline,
      deviation,
      integrationId,
      topPostTitle,
      rule,
    } = params;

    const title = rule
      ? `Alert rule: ${metric} on ${integrationName}`
      : `${direction === 'spike' ? 'Spike' : 'Drop'} in ${integrationName} ${metric}`;

    let message = `${metric} ${
      direction === 'spike' ? 'jumped to' : 'fell to'
    } ${value.toLocaleString()} vs a 28-day average of ${baseline.toLocaleString()}.`;
    if (rule?.comparator === 'gte' || rule?.comparator === 'lte') {
      const condition =
        rule.comparator === 'gte' ? 'is at or above' : 'is at or below';
      message = `Your alert rule fired: ${metric} on ${integrationName} ${condition} ${rule.threshold.toLocaleString()}. Actual value: ${rule.value.toLocaleString()}.`;
    } else if (rule?.comparator === 'change_pct') {
      const condition = rule.direction === 'down' ? 'goes down by' : 'goes up by';
      const actualChange = rule.deviation * 100;
      const formattedChange = `${actualChange >= 0 ? '+' : ''}${actualChange.toLocaleString(
        undefined,
        { maximumFractionDigits: 2 }
      )}%`;
      message = `Your alert rule fired: ${metric} on ${integrationName} ${condition} ${rule.threshold.toLocaleString()}%. Actual change: ${formattedChange} week-over-week (latest 7 days: ${rule.value.toLocaleString()}, prior 7 days: ${rule.baseline.toLocaleString()}).`;
    }
    if (topPostTitle) {
      message += ` — likely driven by "${topPostTitle}"`;
    }

    const link = `/analytics?tab=insights&section=alerts&integrations=${integrationId}&metric=${encodeURIComponent(
      metricKey
    )}`;

    await this.notify({
      orgId,
      category: 'analytics',
      title,
      message,
      link,
      metadata: { integrationId, metric, direction, deviation },
      digest: true,
      channels: { email: true, push: false, inApp: true },
    });
  }

  // 6.9: weekly "your week in numbers" summary. Category `analytics` (shares the
  // anomaly toggle), digest: false — this IS the weekly digest, so it should not
  // be re-batched. Deep-links to /analytics. Modeled on notifyAnalyticsAnomaly.
  async notifyWeeklyAnalyticsSummary(params: {
    orgId: string;
    // `format` mirrors the Analytics UI: percent metrics render as `60%` and
    // their change as percentage points (`+10 pp`); counts render `+20%`.
    metrics: {
      label: string;
      thisWeek: number;
      changePct: number | null;
      format?: MetricFormat;
    }[];
    topPostTitle?: string;
    bestChannelName?: string;
    anomalyRecap?: string;
  }) {
    const { orgId, metrics, topPostTitle, bestChannelName, anomalyRecap } =
      params;

    const title = 'Your week in numbers';

    const metricParts = metrics.map((m) => {
      const format = m.format ?? 'count';
      const change =
        m.changePct === null
          ? ''
          : ` (${this._formatWeeklyMetricChange(m.changePct, format)})`;
      return `${m.label} ${this._formatWeeklyMetricValue(
        m.thisWeek,
        format
      )}${change}`;
    });

    let message = metricParts.length
      ? `Here's your week in numbers — ${metricParts.join(', ')}.`
      : `Here's your week in numbers.`;
    if (bestChannelName) message += ` Best channel: ${bestChannelName}.`;
    if (topPostTitle) message += ` Top post: "${topPostTitle}".`;
    if (anomalyRecap) message += ` ${anomalyRecap}.`;

    await this.notify({
      orgId,
      category: 'analytics',
      title,
      message,
      link: '/analytics',
      metadata: {
        metrics: metrics.map((m) => ({
          label: m.label,
          value: m.thisWeek,
          format: m.format ?? 'count',
          changePct: m.changePct,
        })),
        bestChannel: bestChannelName,
        topPost: topPostTitle,
      },
      digest: false,
      channels: { email: true, push: false, inApp: true },
    });
  }

  async notifyCommentDigest(
    orgId: string,
    totalNewComments: number,
    posts: { id: string; content?: string | null; integration?: { name?: string | null } | null; socialComments: any[]; _count?: { socialComments: number } }[],
    notifiedAt?: Date
  ) {
    if (totalNewComments <= 5) return;

    const htmlParts: string[] = [];
    for (const post of posts) {
      const commentCount = post._count?.socialComments ?? post.socialComments.length;
      const platform = this._escapeHtml(post.integration?.name ?? 'Unknown');
      const postTitle = this._escapeHtml(
        post.content
          ? post.content.substring(0, 120)
          : `Post #${post.id}`
      );
      htmlParts.push(
        `<div style="margin-bottom:16px;padding-bottom:12px;border-bottom:1px solid #e5e7eb;">
          <strong style="color:#1f2937;">${platform}</strong>
          <p style="margin:4px 0;color:#374151;">${postTitle}</p>
          <span style="font-size:13px;color:#6b7280;">${commentCount} new comment${commentCount === 1 ? '' : 's'}</span>
        </div>`
      );
    }

    const html = `
      <p style="color:#374151;margin-bottom:16px;">
        You have <strong>${totalNewComments}</strong> new comment${totalNewComments === 1 ? '' : 's'} across <strong>${posts.length}</strong> post${posts.length === 1 ? '' : 's'} in the last 6 hours.
      </p>
      ${htmlParts.join('')}
      <p style="margin-top:16px;font-size:13px;color:#6b7280;">
        <a href="${process.env.FRONTEND_URL || ''}/posts" style="color:#6366f1;">View all posts</a>
      </p>`;

    await this.notify({
      orgId,
      category: 'comments',
      title: 'Comment inbox backlog',
      message: `You have ${totalNewComments} unhandled comments in your inbox. Responding quickly improves engagement.`,
      metadata: { backlogCount: totalNewComments, posts: posts.map((p) => p.id) },
      channels: { email: true, push: false, inApp: true },
      digest: true,
      html,
    });
    if (notifiedAt) {
      await this._organizationRepository.setCommentDigestLastNotifiedAt(orgId, notifiedAt);
    }
  }

  async notifyStreakReminder(orgId: string) {
    const title = 'Keep your streak alive!';
    const message =
      'You have 2 hours left to keep your posting streak alive. Schedule or publish a post to keep it going.';
    await this.notify({
      orgId,
      category: 'streak',
      title,
      message,
      channels: { email: true, push: false, inApp: true },
    });
  }

  // Weekly digest formatting stays consistent with the Analytics UI: percent
  // values keep their `%` suffix and percent changes are point differences (`pp`).
  private _formatWeeklyMetricValue(
    value: number,
    format: MetricFormat
  ): string {
    if (format === 'percent') {
      return `${value.toLocaleString(undefined, {
        maximumFractionDigits: 1,
      })}%`;
    }
    if (format === 'currency') {
      return new Intl.NumberFormat('en-US', {
        style: 'currency',
        currency: 'USD',
      }).format(value);
    }
    return value.toLocaleString();
  }

  private _formatWeeklyMetricChange(
    change: number,
    format: MetricFormat
  ): string {
    const sign = change >= 0 ? '+' : '';
    if (format === 'percent') {
      return `${sign}${change.toLocaleString(undefined, {
        maximumFractionDigits: 1,
      })} pp`;
    }
    if (format === 'currency') {
      return `${sign}${change.toLocaleString(undefined, {
        maximumFractionDigits: 1,
      })}%`;
    }
    return `${sign}${Math.round(change)}%`;
  }

  hasEmailProvider() {
    return this._emailService.hasProvider();
  }

  hasPushProvider() {
    return this._pushService.hasProvider();
  }

  // NOTIF-01: escape user-controlled strings before interpolating into email HTML.
  private _escapeHtml(text: string): string {
    return escapeHtml(text);
  }
}
