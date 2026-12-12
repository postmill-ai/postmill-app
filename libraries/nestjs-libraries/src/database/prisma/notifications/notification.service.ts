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
  BroadcastNotificationDto,
  ChannelToggles,
  DigestFrequency,
  NotificationCategory,
  UpdateNotificationPreferenceDto,
} from '@postmill-ai/nestjs-libraries/dtos/notifications/notification-preference.dto';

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
  html?: string;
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
    return this._notificationRepository.getNotificationsPaginated(
      organizationId,
      '',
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

  async deleteNotification(id: string, organizationId: string) {
    return this._notificationRepository.deleteNotification(id, organizationId);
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
        afterCommit: async (before) => {
          committed = true;
          if (
            body.digestFrequency === 'instant' &&
            (before.digestFrequency === 'daily' ||
              before.digestFrequency === 'weekly')
          ) {
            await this._flushPendingDigests(userId, before);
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
    preferences: NotificationPreferenceData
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

    const subject = `[Postmill] ${
      preferences.digestFrequency === 'weekly' ? 'Weekly' : 'Daily'
    } digest`;
    const organizationIds = await this._digestService.getOrganizationIdsForUser(userId);
    for (const organizationId of organizationIds) {
      // Same claim protocol and drain-time gates as DigestActivity.sendOneDigest.
      // A batch an in-flight cron delivery already claimed comes back first and
      // keeps its delivery key, so the email is sent once; the next claim takes
      // the rows outside it. Repeat until nothing is left for this organization.
      for (;;) {
        const pending = await this._digestService.claimPendingForUser(
          userId,
          organizationId
        );
        if (pending.length === 0) break;

        const deliveryId = pending[0].deliveryId;
        if (!deliveryId) {
          throw new Error('Claimed digest batch is missing its delivery id');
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
            const result = await this._emailService.sendEmailSync(
              email,
              subject,
              formatDigestBody(deliverable),
              undefined,
              undefined,
              `digest_delivery_${deliveryId}`
            );
            // A skipped send keeps the batch claimed for the retry or the next
            // sweep; stop instead of re-claiming the same batch forever.
            if (result?.status !== 'sent') break;
            await this._digestService.markDeliveryEnqueued(deliveryId);
          }
        }
        await this._digestService.deleteByDeliveryId(deliveryId);
      }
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

  async notify(options: NotifyOptions): Promise<void> {
    const {
      orgId,
      category,
      title,
      message,
      link,
      metadata,
      channels: requestedChannels,
      digest = false,
      override = false,
      targetUserIds,
      html,
    } = options;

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

      if (channels.email && this._channelEnabled(prefs, category, 'email', override)) {
        emailRecipients.push({ userId: user.id, email: user.email });
      }

      if (channels.push && this._channelEnabled(prefs, category, 'push', override)) {
        pushUserIds.push(user.id);
      }

      if (channels.inApp && this._channelEnabled(prefs, category, 'inApp', override)) {
        inAppUserIds.push(user.id);
      }
    }

    // NOTIF-12: only create the shared in-app notification row if recipients exist.
    let notification: { id: string } | undefined;
    if (inAppUserIds.length > 0) {
      notification = await this._notificationRepository.createNotification({
        organizationId: orgId,
        type: category,
        title,
        content: message,
        link,
        metadata,
      });
    }

    // Email channel: respect per-user digest frequency for digest-eligible items.
    if (emailRecipients.length > 0) {
      if (digest) {
        await this._routeDigestEmails(orgId, category, title, message, emailRecipients, html);
      } else {
        for (const recipient of emailRecipients) {
          await this.sendEmail(recipient.email, title, message);
        }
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
    const instantRecipients: string[] = [];

    // Read the frequency and enqueue under the same per-user advisory lock as
    // preference saves. A frequency change cannot commit between those two
    // steps; if it lands first we see the new frequency, and if it lands after
    // it reconciles the row we just queued (daily/weekly → instant flushes it,
    // → never discards it). Instant sends happen after the lock so the
    // transaction never wraps provider I/O.
    await this._preferenceService.withUserLocks(
      recipients.map((r) => r.userId),
      async (client) => {
        // Both the frequency read and the queue insert run on the transaction
        // client that holds the lock, so a routing pass never borrows a second
        // pooled connection while it waits.
        const frequencies = await this._preferenceService.getDigestFrequencies(
          recipients.map((r) => r.userId),
          client
        );
        const queuedRecipients: string[] = [];

        for (const recipient of recipients) {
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
      await this.sendEmail(to, title, message);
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
  async notifyPostPublishFailure(
    orgId: string,
    integrationName: string,
    postId: string,
    subStep?: string,
    errMessage?: string
  ) {
    const subject = subStep
      ? `Post published with ${subStep} failure`
      : 'Post publish failure';
    const baseMessage = subStep
      ? `Your post on ${integrationName} was published, but the "${subStep}" step failed.`
      : `Your post on ${integrationName} could not be published.`;
    const detail = errMessage ? ` ${errMessage}` : ' Please review the error details.';
    await this.notify({
      orgId,
      category: 'post_failed',
      title: subject,
      message: `${baseMessage}${detail}`,
      metadata: { postId, integrationName, subStep, errMessage },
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
    const message = `Your post has been published on ${integrationName} at ${releaseURL}`;
    await this.notify({
      orgId,
      category: 'post_published',
      title,
      message,
      link: releaseURL,
      metadata: { postId, integrationName, releaseURL },
      channels: { email: true, push: false, inApp: true },
      digest: true,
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
          message: email.html,
          link: `${frontendUrl}/settings/subscription`,
          targetUserIds: [owner.user.id],
          channels: { email: true, push: false, inApp: false, comms: false },
          override: true,
        });
      })
    );
  }

  async notifyMediaProviderQuota(orgId: string, provider: string) {
    const team = await this._organizationRepository.getTeam(orgId);
    const ownerIds = (team?.users ?? [])
      .filter(
        (member) =>
          member.roleRef?.key === 'owner' &&
          !member.disabled &&
          member.user.activated !== false
      )
      .map((member) => member.user.id);
    if (ownerIds.length === 0) return;

    await this.notify({
      orgId,
      category: 'media',
      title: 'Media provider quota reached',
      message: `${provider} reported that its quota or billing limit was reached. Review the provider plan or credentials in AI media settings before retrying.`,
      link: '/settings/content/ai-media',
      metadata: { provider, reason: 'quota' },
      targetUserIds: ownerIds,
      channels: { email: true, push: false, inApp: true, comms: false },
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
    metrics: { label: string; thisWeek: number; changePct: number | null }[];
    topPostTitle?: string;
    bestChannelName?: string;
    anomalyRecap?: string;
  }) {
    const { orgId, metrics, topPostTitle, bestChannelName, anomalyRecap } =
      params;

    const title = 'Your week in numbers';

    const metricParts = metrics.map((m) => {
      const change =
        m.changePct === null
          ? ''
          : ` (${m.changePct >= 0 ? '+' : ''}${m.changePct}%)`;
      return `${m.label} ${m.thisWeek.toLocaleString()}${change}`;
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
    posts: { id: string; content?: string | null; integration?: { name?: string | null } | null; socialComments: any[] }[]
  ) {
    if (totalNewComments <= 5) return;

    const htmlParts: string[] = [];
    for (const post of posts) {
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
          <span style="font-size:13px;color:#6b7280;">${post.socialComments.length} new comment${post.socialComments.length === 1 ? '' : 's'}</span>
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

  hasEmailProvider() {
    return this._emailService.hasProvider();
  }

  hasPushProvider() {
    return this._pushService.hasProvider();
  }

  // NOTIF-01: escape user-controlled strings before interpolating into email HTML.
  private _escapeHtml(text: string): string {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
}
