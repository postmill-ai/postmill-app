import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import type { CalendarShareScope, State } from '@prisma/client';
import { sanitizePostContent } from '@postmill-ai/helpers/utils/sanitize.post.content';
import { isVideoPath } from '@postmill-ai/helpers/utils/video.extensions';
import { CampaignsService } from '@postmill-ai/nestjs-libraries/database/prisma/campaigns/campaigns.service';
import { BrandsService } from '@postmill-ai/nestjs-libraries/brands/brands.service';
import { AuditService } from '@postmill-ai/nestjs-libraries/database/prisma/audit/audit.service';
import {
  CalendarShareRepository,
  PENDING_REVIEW_PAGE_SIZE,
  type CalendarShareTarget,
} from './calendar-share.repository';

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
const MAX_EXPIRY_MS = 365 * DAY_MS;
const MAX_RANGE_MS = 92 * DAY_MS;

export interface CalendarShareInput {
  scope: CalendarShareScope;
  campaignId?: string;
  brandId?: string;
}

export interface SaveCalendarShareInput extends CalendarShareInput {
  enabled?: boolean;
  approvalsEnabled?: boolean;
  expiresAt?: string;
}

interface ShareRecord extends CalendarShareTarget {
  id: string;
  token: string;
  enabled: boolean;
  approvalsEnabled: boolean;
  expiresAt: Date;
  campaign: { id: string; name: string; deletedAt: Date | null } | null;
  brand: { id: string; name: string | null } | null;
  organization: { pausedAt: Date | null };
}

interface PostRecord {
  id: string;
  campaignId: string | null;
  content: string;
  image: string | null;
  publishDate: Date;
  intervalInDays: number | null;
  state: State;
  approvalStatus: string | null;
  pausedAt: Date | null;
  clientApprovedBy: string | null;
  clientApprovedAt: Date | null;
  clientChangesRequestedBy: string | null;
  clientChangesRequestedAt: Date | null;
  clientChangeNote: string | null;
  integration: {
    providerIdentifier: string;
    name: string;
    picture: string | null;
  } | null;
}

@Injectable()
export class CalendarShareService {
  constructor(
    private readonly _repository: CalendarShareRepository,
    private readonly _campaigns: CampaignsService,
    private readonly _brands: BrandsService,
    private readonly _audit: AuditService,
  ) {}

  private async _target(
    organizationId: string,
    input: CalendarShareInput,
  ): Promise<CalendarShareTarget> {
    if (input.scope === 'CAMPAIGN') {
      if (!input.campaignId || input.brandId) {
        throw new BadRequestException('A campaign scope requires only campaignId');
      }
      const campaign = await this._campaigns.get(input.campaignId, organizationId);
      if (!campaign) throw new NotFoundException('Campaign not found');
      return {
        organizationId,
        scope: input.scope,
        scopeKey: `campaign:${input.campaignId}`,
        campaignId: input.campaignId,
        brandId: null,
      };
    }
    if (input.scope === 'BRAND') {
      if (!input.brandId || input.campaignId) {
        throw new BadRequestException('A brand scope requires only brandId');
      }
      await this._brands.getBrandOwnedStrict(organizationId, input.brandId);
      return {
        organizationId,
        scope: input.scope,
        scopeKey: `brand:${input.brandId}`,
        campaignId: null,
        brandId: input.brandId,
      };
    }
    if (input.scope === 'ALL') {
      if (input.campaignId || input.brandId) {
        throw new BadRequestException('An all-posts scope accepts no target id');
      }
      return {
        organizationId,
        scope: input.scope,
        scopeKey: 'all',
        campaignId: null,
        brandId: null,
      };
    }
    throw new BadRequestException('Invalid calendar share scope');
  }

  private _expiry(value: string | undefined, fallback?: Date): Date {
    const candidate = value === undefined
      ? fallback ?? new Date(Date.now() + WEEK_MS)
      : new Date(value);
    const now = Date.now();
    if (!Number.isFinite(candidate.getTime()) || candidate.getTime() <= now) {
      throw new BadRequestException('Expiry must be in the future');
    }
    if (candidate.getTime() > now + MAX_EXPIRY_MS) {
      throw new BadRequestException('Expiry cannot be more than one year in the future');
    }
    return candidate;
  }

  private _managementShare(share: ShareRecord) {
    return {
      token: share.token,
      scope: share.scope,
      campaignId: share.campaignId,
      brandId: share.brandId,
      enabled: share.enabled,
      approvalsEnabled: share.approvalsEnabled,
      expiresAt: share.expiresAt,
    };
  }

  async getShare(organizationId: string, input: CalendarShareInput) {
    const target = await this._target(organizationId, input);
    const share = await this._repository.findShare(organizationId, target.scopeKey);
    return share ? this._managementShare(share as ShareRecord) : null;
  }

  async saveShare(organizationId: string, input: SaveCalendarShareInput) {
    const target = await this._target(organizationId, input);
    const existing = await this._repository.findShare(
      organizationId,
      target.scopeKey,
    ) as ShareRecord | null;
    const enabled = input.enabled ?? existing?.enabled ?? true;
    const approvalsEnabled = input.approvalsEnabled ?? existing?.approvalsEnabled ?? false;
    const expiresAt = this._expiry(input.expiresAt, existing?.expiresAt);
    // A settings save writes `enabled` only to disable. The update below runs
    // only while the row read was enabled (re-enabling rotates through
    // rotateTokenIfDisabled), so writing `true` could only resurrect a link a
    // concurrent request just disabled, on its old token.
    const settings = {
      approvalsEnabled,
      expiresAt,
      ...(input.enabled === false ? { enabled: false } : {}),
    };

    // First save: create once. A concurrent request may win the unique
    // (organizationId, scopeKey) race; we then reuse its row instead of
    // replacing the token its successful response already returned.
    if (!existing) {
      const created = await this._repository.createShareIfAbsent(target, {
        token: randomBytes(32).toString('hex'),
        enabled,
        approvalsEnabled,
        expiresAt,
      });
      if (created) return this._managementShare(created as ShareRecord);
    }

    const current = existing ?? await this._repository.findShare(
      organizationId,
      target.scopeKey,
    ) as ShareRecord | null;
    if (!current) throw new NotFoundException('Calendar share not found');

    // Re-enable rotates the token exactly once. If a concurrent re-enable wins
    // the conditional write, fall through and return the token it persisted so
    // both successful responses contain a link that resolves.
    if (!current.enabled && enabled) {
      const rotated = await this._repository.rotateTokenIfDisabled(
        organizationId,
        target.scopeKey,
        {
          token: randomBytes(32).toString('hex'),
          enabled: true,
          approvalsEnabled,
          expiresAt,
        },
      );
      if (rotated) return this._managementShare(rotated as ShareRecord);
    } else {
      const updated = await this._repository.updateShare(
        organizationId,
        target.scopeKey,
        settings,
      );
      if (updated) return this._managementShare(updated as ShareRecord);
    }

    const persisted = await this._repository.findShare(
      organizationId,
      target.scopeKey,
    ) as ShareRecord | null;
    if (!persisted) throw new NotFoundException('Calendar share not found');
    return this._managementShare(persisted);
  }

  async disableShare(organizationId: string, input: CalendarShareInput) {
    const target = await this._target(organizationId, input);
    const share = await this._repository.disableShare(organizationId, target.scopeKey);
    return share ? this._managementShare(share as ShareRecord) : null;
  }

  private async _activeShare(token: string): Promise<ShareRecord> {
    const share = await this._repository.findActiveByToken(token, new Date()) as ShareRecord | null;
    if (
      !share ||
      (share.scope === 'CAMPAIGN' && (!share.campaign || share.campaign.deletedAt)) ||
      (share.scope === 'BRAND' && !share.brand)
    ) {
      throw new NotFoundException('Calendar preview unavailable');
    }
    return share;
  }

  private _range(startDate: string, endDate: string) {
    const start = new Date(startDate);
    const end = new Date(endDate);
    if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || start > end) {
      throw new BadRequestException('Invalid calendar date range');
    }
    if (end.getTime() - start.getTime() > MAX_RANGE_MS) {
      throw new BadRequestException('Calendar date range cannot exceed 92 days');
    }
    return { start, end };
  }

  private _reference(token: string, postId: string): string {
    return createHmac('sha256', token).update(postId).digest('base64url');
  }

  private _assetPath(value: string | null): string | null {
    if (!value) return null;
    const path = value.split(/[?#]/, 1)[0].trim();
    return path && !/[\u0000-\u001f]/.test(path) ? path : null;
  }

  private _media(image: string | null) {
    if (!image) return [];
    try {
      const parsed: unknown = JSON.parse(image);
      if (!Array.isArray(parsed)) return [];
      return parsed.flatMap((item) => {
        const path = this._assetPath(typeof item?.path === 'string' ? item.path : null);
        return path ? [{ path, kind: isVideoPath(path) ? 'video' as const : 'image' as const }] : [];
      });
    } catch {
      return [];
    }
  }

  private _publicPost(share: ShareRecord, post: PostRecord) {
    const state =
      post.state === 'PUBLISHED' &&
      !!post.intervalInDays &&
      post.intervalInDays > 0 &&
      post.publishDate.getTime() > Date.now()
        ? 'QUEUE'
        : post.state;
    // Campaign drafts created before the approval flow (or tagged into a
    // campaign later) have no stored status and are treated as pending.
    const pendingApproval =
      !post.approvalStatus || post.approvalStatus === 'pending';
    return {
      reference: this._reference(share.token, post.id),
      content: sanitizePostContent(post.content),
      media: this._media(post.image),
      platform: post.integration ? {
        identifier: post.integration.providerIdentifier,
        name: post.integration.name,
        picture: this._assetPath(post.integration.picture),
      } : null,
      publishDate: post.publishDate,
      state,
      approvalStatus: post.approvalStatus,
      paused: state === 'QUEUE' && !!(post.pausedAt || share.organization.pausedAt),
      reviewable: post.state === 'DRAFT' && pendingApproval && !!post.campaignId,
      clientApprovedBy: post.clientApprovedBy,
      clientApprovedAt: post.clientApprovedAt,
      clientChangesRequestedBy: post.clientChangesRequestedBy,
      clientChangesRequestedAt: post.clientChangesRequestedAt,
      clientChangeNote: post.clientChangeNote,
    };
  }

  private _occurrencesInRange(posts: PostRecord[], start: Date, end: Date) {
    return posts.flatMap((post) => {
      if (!post.intervalInDays || post.intervalInDays <= 0) {
        return [post];
      }

      const intervalMs = post.intervalInDays * DAY_MS;
      const baseTime = post.publishDate.getTime();
      const firstIndex = Math.max(
        0,
        Math.ceil((start.getTime() - baseTime) / intervalMs),
      );
      const occurrences = [];
      for (let index = firstIndex; ; index++) {
        const occurrenceTime = baseTime + index * intervalMs;
        if (occurrenceTime > end.getTime()) break;
        occurrences.push({ ...post, publishDate: new Date(occurrenceTime) });
      }
      return occurrences;
    }).sort((a, b) =>
      a.publishDate.getTime() - b.publishDate.getTime() || a.id.localeCompare(b.id)
    );
  }

  async getPublicCalendar(token: string, startDate: string, endDate: string) {
    const share = await this._activeShare(token);
    const { start, end } = this._range(startDate, endDate);
    const posts = await this._repository.listPublicPosts(share, start, end);
    const occurrences = this._occurrencesInRange(
      posts as unknown as PostRecord[],
      start,
      end,
    );
    return {
      title: share.campaign?.name || share.brand?.name || 'All posts',
      scope: share.scope,
      expiresAt: share.expiresAt,
      approvalsEnabled: share.approvalsEnabled,
      posts: occurrences.map((post) => this._publicPost(share, post)),
    };
  }

  private _name(value: string): string {
    const name = value.trim();
    if (!name) throw new BadRequestException('Name is required');
    if (name.length > 80) throw new BadRequestException('Name is too long');
    return name;
  }

  private async _resolveReviewPost(
    share: ShareRecord,
    reference: string,
  ): Promise<{ id: string; campaignId: string; campaignName?: string }> {
    const expected = Buffer.from(reference);
    let cursor: string | undefined;

    for (;;) {
      const posts = await this._repository.listPendingReviewPosts(share, cursor);
      const match = posts.find((post) => {
        const actual = Buffer.from(this._reference(share.token, post.id));
        return actual.length === expected.length && timingSafeEqual(actual, expected);
      });
      if (match?.campaignId) {
        return {
          id: match.id,
          campaignId: match.campaignId,
          campaignName: match.campaign?.name,
        };
      }
      if (posts.length < PENDING_REVIEW_PAGE_SIZE) {
        throw new NotFoundException('Post unavailable');
      }
      cursor = posts[posts.length - 1].id;
    }
  }

  async reviewPost(
    token: string,
    reference: string,
    action: 'approve' | 'request-changes',
    reviewerName: string,
    note?: string,
  ) {
    const share = await this._activeShare(token);
    if (!share.approvalsEnabled) throw new ForbiddenException('Approvals are disabled');
    const name = this._name(reviewerName);
    const trimmedNote = note?.trim() || null;
    if (trimmedNote && trimmedNote.length > 2000) {
      throw new BadRequestException('Change note is too long');
    }
    const { id: postId, campaignId, campaignName } = await this._resolveReviewPost(share, reference);
    const now = new Date();
    const result = await this._repository.transitionReview(
      share,
      postId,
      action,
      name,
      trimmedNote,
      now,
    );
    if (!result.count) throw new NotFoundException('Post unavailable');
    await this._audit.create({
      organizationId: share.organizationId,
      action:
        action === 'approve'
          ? 'campaign.draft.client_approve'
          : 'campaign.draft.client_request_changes',
      entity: 'campaign',
      entityId: campaignId,
      entityName: campaignName || undefined,
      details: JSON.stringify({ postId, clientName: name }),
    });
    return action === 'approve'
      ? {
          approvalStatus: 'approved',
          clientApprovedBy: name,
          clientApprovedAt: now,
        }
      : {
          approvalStatus: 'rejected',
          clientChangesRequestedBy: name,
          clientChangesRequestedAt: now,
          clientChangeNote: trimmedNote,
        };
  }
}
