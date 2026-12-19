import {
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import dayjs from 'dayjs';
import { v4 as uuidv4 } from 'uuid';
import { PostsRepository } from '@postmill-ai/nestjs-libraries/database/prisma/posts/posts.repository';
import { PostsService } from '@postmill-ai/nestjs-libraries/database/prisma/posts/posts.service';
import { OrganizationService } from '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.service';
import { AuditService } from '@postmill-ai/nestjs-libraries/database/prisma/audit/audit.service';
import { NotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service';
import {
  inngest,
  isInngestEnabled,
} from '@postmill-ai/nestjs-libraries/inngest/inngest.client';

const RESUME_DISPATCH_CLAIM_TIMEOUT_MS = 5 * 60 * 1000;

@Injectable()
export class PostPauseService {
  private readonly logger = new Logger(PostPauseService.name);

  constructor(
    private readonly _postsRepository: PostsRepository,
    private readonly _postsService: PostsService,
    private readonly _organizationService: OrganizationService,
    private readonly _auditService: AuditService,
    private readonly _notificationService: NotificationService
  ) {}

  async getStatus(orgId: string) {
    const organization = await this._organizationService.getPauseState(orgId);
    if (!organization) {
      throw new NotFoundException('Organization not found');
    }

    const now = new Date();
    const [futurePosts, recurringPosts, missedPosts] = await Promise.all([
      this._postsRepository.getFutureQueuedPosts(orgId, now),
      this._postsRepository.getRecurringPublishedPosts(orgId),
      this._postsRepository.getHeldPosts(orgId),
    ]);
    const scheduledPosts = [...futurePosts, ...recurringPosts];
    const profile = organization.pausedBy?.profile;
    const pausedByName = [profile?.name, profile?.lastName]
      .filter(Boolean)
      .join(' ')
      .trim();

    return {
      organizationName: organization.name,
      paused: !!organization.pausedAt,
      resumeDispatchPending: !!organization.resumeDispatchPausedAt,
      pausedAt: organization.pausedAt,
      pausedById: organization.pausedById,
      pausedByName: pausedByName || null,
      scheduledCount: scheduledPosts.length,
      channelCount: new Set(
        scheduledPosts.map((post) => post.integrationId)
      ).size,
      missedPosts: missedPosts.map((post) => ({
        id: post.id,
        content: post.content,
        publishDate: post.publishDate,
        pausedAt: post.pausedAt,
        intervalInDays: post.intervalInDays,
        kind: (post.intervalInDays ?? 0) > 0 ? 'repeat' : 'post',
        integration: post.integration,
      })),
    };
  }

  async pause(orgId: string, userId: string) {
    const transitioned = await this._organizationService.pause(
      orgId,
      userId,
      new Date()
    );
    const status = await this.getStatus(orgId);
    if (transitioned) {
      await this._recordTransition(
        orgId,
        userId,
        'pause',
        status.organizationName,
        status.scheduledCount
      );
    }
    return status;
  }

  async resume(orgId: string, userId: string) {
    const organization = await this._organizationService.getPauseState(orgId);
    if (!organization) {
      throw new NotFoundException('Organization not found');
    }
    const recovering =
      !organization.pausedAt && !!organization.resumeDispatchPausedAt;
    if (!organization.pausedAt && !recovering) {
      return this.getStatus(orgId);
    }

    const resumedAt = new Date();
    let pausedAt = organization.resumeDispatchPausedAt!;
    let pendingAt = organization.resumeDispatchPendingAt;
    let previousClaim = organization.resumeDispatchClaimedAt;
    if (!recovering) {
      pausedAt = organization.pausedAt!;
      await this._postsRepository.markMissedQueuedPosts(
        orgId,
        resumedAt,
        pausedAt
      );
      const transitioned = await this._organizationService.resume(
        orgId,
        pausedAt
      );
      if (!transitioned.count || !transitioned.pendingAt) {
        return this.getStatus(orgId);
      }
      pausedAt = transitioned.pausedAt ?? pausedAt;
      pendingAt = transitioned.pendingAt;
      previousClaim = transitioned.claimedAt ?? null;
    }

    if (
      previousClaim &&
      resumedAt.getTime() - previousClaim.getTime() <
        RESUME_DISPATCH_CLAIM_TIMEOUT_MS
    ) {
      const status = await this.getStatus(orgId);
      if (!recovering) {
        await this._recordTransition(
          orgId,
          userId,
          'resume',
          organization.name,
          status.scheduledCount
        );
      }
      return status;
    }
    const claimedAt = await this._organizationService.claimResumeDispatch(
      orgId,
      pausedAt,
      pendingAt,
      previousClaim
    );
    if (!claimedAt) {
      const status = await this.getStatus(orgId);
      if (!recovering) {
        await this._recordTransition(
          orgId,
          userId,
          'resume',
          organization.name,
          status.scheduledCount
        );
      }
      return status;
    }
    pendingAt ??= claimedAt;

    let dispatchFailed = false;
    if (isInngestEnabled()) {
      await inngest
        .send({
          name: 'post/resume',
          data: { organizationId: orgId },
          id: `post_resume_${orgId}_${uuidv4()}`,
        })
        .catch((error) => {
          dispatchFailed = true;
          this.logger.warn(
            `Failed to send post/resume for organization ${orgId}: ${(error as Error)?.message}`
          );
        });
    }

    const futurePosts = await this._postsRepository.getFutureQueuedPosts(
      orgId,
      resumedAt
    );
    for (const post of futurePosts) {
      // KAN-442: a post due between the transition and this redispatch can
      // already be claimed by its original run (QUEUE -> PUBLISHING). Never
      // cancel/restart an in-flight publish — the new run would cancel it and
      // then mark it "Already posted". Re-read the live claim state first, and
      // dispatch without a cancel so a claim that lands after this read still
      // leaves the original run alone.
      const claim = await this._postsRepository.getPublishState(post.id, orgId);
      if (!claim || claim.state !== 'QUEUE' || claim.pausedAt) {
        continue;
      }

      await this._postsService.startWorkflow(
        post.integration.providerIdentifier,
        post.id,
        orgId,
        'QUEUE',
        post.integration.providerVersion ?? undefined,
        { cancelExisting: false }
      );
    }

    const recurringPosts =
      await this._postsRepository.getRecurringPublishedPosts(orgId);
    for (const post of recurringPosts) {
      const firstAfterPause = this._nextOccurrence(
        post.publishDate,
        post.intervalInDays!,
        new Date(pausedAt.getTime() - 1)
      );
      if (firstAfterPause.isAfter(dayjs(pendingAt))) {
        continue;
      }

      await this._postsRepository.markPostPaused(post.id, orgId, pausedAt);
      // KAN-442: schedule after the post-commit cutoff on the first resume and
      // after the current claim on recovery. Replaying an earlier occurrence
      // could double-publish when its chain did not actually stop; the stored
      // cursors above only decide which stopped chains need a restart.
      const nextOccurrence = this._nextOccurrence(
        post.publishDate,
        post.intervalInDays!,
        recovering ? claimedAt : pendingAt
      );
      await this._postsService
        .startRepeatWorkflow(
          post.integration.providerIdentifier,
          post.id,
          orgId,
          nextOccurrence.toISOString(),
          post.integration.providerVersion ?? undefined
        )
        .catch((error) => {
          dispatchFailed = true;
          this.logger.warn(
            `Failed to resume repeat workflow for post ${post.id}: ${(error as Error)?.message}`
          );
        });
    }

    if (dispatchFailed) {
      await this._organizationService.releaseResumeDispatch(orgId, claimedAt);
    } else {
      await this._organizationService.completeResumeDispatch(
        orgId,
        pendingAt,
        claimedAt
      );
      await this._organizationService.releaseResumeDispatch(orgId, claimedAt);
    }

    if (!recovering) {
      await this._recordTransition(
        orgId,
        userId,
        'resume',
        organization.name,
        futurePosts.length
      );
    }

    return this.getStatus(orgId);
  }

  private _nextOccurrence(
    publishDate: Date,
    intervalInDays: number,
    after: Date
  ) {
    const start = dayjs(publishDate);
    const intervalMs = intervalInDays * 24 * 60 * 60 * 1000;
    const occurrences = Math.max(
      0,
      Math.floor((after.getTime() - start.valueOf()) / intervalMs) + 1
    );
    return start.add(occurrences * intervalInDays, 'day');
  }

  private async _recordTransition(
    orgId: string,
    userId: string,
    action: 'pause' | 'resume',
    organizationName: string,
    scheduledCount: number
  ) {
    await this._auditService.record({
      orgId,
      userId,
      action,
      resource: 'organization',
      resourceId: orgId,
      resourceName: organizationName,
      metadata: { scheduledCount },
    });

    try {
      const team = await this._organizationService.getTeam(orgId);
      const targetUserIds = (team?.users ?? [])
        .filter(
          (member) =>
            !member.disabled &&
            member.user.activated !== false &&
            member.roleRef?.isSystem &&
            ['owner', 'admin'].includes(member.roleRef.key)
        )
        .map((member) => member.user.id);
      const paused = action === 'pause';
      await this._notificationService.notify({
        orgId,
        category: 'announcements',
        title: paused ? 'Posting paused' : 'Posting resumed',
        message: paused
          ? `All scheduled posts for ${organizationName} are paused.`
          : `Scheduled posting for ${organizationName} has resumed.`,
        link: '/posts',
        metadata: { scheduledCount, action },
        targetUserIds,
      });
    } catch (error) {
      this.logger.warn(
        `Failed to notify admins about posting ${action}: ${(error as Error)?.message}`
      );
    }
  }
}
