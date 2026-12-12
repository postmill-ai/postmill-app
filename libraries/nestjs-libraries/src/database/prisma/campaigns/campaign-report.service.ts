import { Injectable } from '@nestjs/common';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { Response } from 'express';
import { CampaignsRepository } from '@postmill-ai/nestjs-libraries/database/prisma/campaigns/campaigns.repository';
import { CampaignItemRepository } from '@postmill-ai/nestjs-libraries/database/prisma/campaigns/campaign-item.repository';
import { CampaignItemResolverRepository } from '@postmill-ai/nestjs-libraries/database/prisma/campaigns/campaign-item.resolver';
import { PostsService } from '@postmill-ai/nestjs-libraries/database/prisma/posts/posts.service';
import { ENTITY_ENUM_TO_SLUG } from '@postmill-ai/nestjs-libraries/database/prisma/campaigns/campaign-entity.types';
import { campaignReportHtml } from '@postmill-ai/nestjs-libraries/database/prisma/campaigns/campaign-report.html';
import {
  computeGoalProgress,
  resolveCampaignGoalWindow,
  type CampaignGoalAnalytics,
} from '@postmill-ai/nestjs-libraries/database/prisma/campaigns/campaign-goal-progress';
import { SocialCommentsService } from '@postmill-ai/nestjs-libraries/database/prisma/social-comments/social.comments.service';
import { AnalyticsService } from '@postmill-ai/nestjs-libraries/analytics/analytics.service';
import { clampWindowToCap } from '@postmill-ai/nestjs-libraries/analytics/date-range.validation';
import type { CampaignEntityType, State } from '@prisma/client';

dayjs.extend(utc);

// Pre-computed campaign analytics threaded into the report where available. The
// service also uses AnalyticsService for goal progress and public-report analytics.
export interface CampaignReportAnalytics {
  series: Record<string, { date: string; value: number; previousValue?: number }[]>;
  byChannel: any[];
  window: { from: string; to: string };
  kpis?: { metric: string; total: number }[];
  derived?: { engagementRate: number | null };
}

function sanitizeCsvCell(value: unknown): string {
  let cell = String(value ?? '');
  // Neutralize CSV formula-injection payloads by prefixing a single quote when
  // a cell starts with one of the characters spreadsheet apps interpret as formulas.
  if (/^[+=\-@\t\r\n]/.test(cell)) {
    cell = `'${cell}`;
  }
  return `"${cell.replace(/"/g, '""')}"`;
}

export interface CampaignReportChannelBreakdown {
  // Stable per-integration identity for aggregation. Internal report only:
  // toPublicJson strips it before the payload leaves the server.
  integrationId: string | null;
  name: string;
  views: number;
  likes: number;
  comments: number;
  posts: number;
}

export interface CampaignReport {
  campaign: any;
  engagement: {
    totalViews: number;
    totalLikes: number;
    totalComments: number;
    avgViews: number;
    avgLikes: number;
    avgComments: number;
    clickTotal: number;
  };
  posts: any[];
  channelBreakdown: CampaignReportChannelBreakdown[];
  itemInventory: Record<string, any[]>;
  goals: Array<{ metric: string; target: number; current: number; pct: number }>;
  analytics?: CampaignReportAnalytics;
}

@Injectable()
export class CampaignReportService {
  constructor(
    private _campaignsRepository: CampaignsRepository,
    private _campaignItems: CampaignItemRepository,
    private _campaignItemResolver: CampaignItemResolverRepository,
    private _postsService: PostsService,
    private _socialCommentsService: SocialCommentsService,
    private _analyticsService: AnalyticsService,
  ) {}

  // Resolve a share token to the campaign's identity so the controller can
  // compute analytics before rendering the public report. Returns null when the
  // token is unknown or sharing is disabled (controller → 404).
  async resolveShareToken(
    token: string
  ): Promise<{ id: string; organizationId: string } | null> {
    const campaign = await this._campaignsRepository.findByShareToken(token);
    if (!campaign || !campaign.shareEnabled) return null;
    return { id: campaign.id, organizationId: campaign.organizationId };
  }

  async buildReport(
    id: string,
    organizationId: string,
    analytics?: CampaignReportAnalytics
  ): Promise<CampaignReport> {
    const campaign = await this._campaignsRepository.findById(id, organizationId);
    if (!campaign) {
      throw new Error('Campaign not found');
    }

    const [engagement, posts, stateCounts, clickTotal, itemCounts, syncedCommentCount] = await Promise.all([
      this._campaignsRepository.getEngagement(id, organizationId),
      this._postsService.getCampaignPosts(organizationId, id),
      this._campaignsRepository.getPostStateCounts(id, organizationId),
      this._campaignsRepository.getCampaignClickTotal(id, organizationId),
      this._campaignItems.countByCampaignGroupedByType(id, organizationId),
      this._socialCommentsService.countCampaignComments(organizationId, id),
    ]);

    // Match the dashboard: totalComments reflects synced, replyable comments.
    engagement.totalComments = syncedCommentCount;

    // Aggregate by integration identity, never by the user-controlled display
    // name. A Map keeps names out of the property-key namespace entirely (so
    // `__proto__`/`constructor` cannot reach Object.prototype), and duplicate
    // display names on different integrations stay separate rows.
    const channelBreakdownById = new Map<string, CampaignReportChannelBreakdown>();
    for (const post of posts) {
      const integrationId = post.integration?.id || null;
      const bucketKey = integrationId ?? '__unknown__';
      let bucket = channelBreakdownById.get(bucketKey);
      if (!bucket) {
        bucket = {
          integrationId,
          name: post.integration?.name || 'Unknown',
          views: 0,
          likes: 0,
          comments: 0,
          posts: 0,
        };
        channelBreakdownById.set(bucketKey, bucket);
      }
      bucket.views += post.lastViews || 0;
      bucket.likes += post.lastLikes || 0;
      bucket.comments += post.lastComments || 0;
      bucket.posts += 1;
    }
    const channelBreakdown = Array.from(channelBreakdownById.values());

    const allItems = await this._campaignItems.listByCampaign(id, organizationId);
    const itemInventory: Record<string, any[]> = {};
    for (const row of itemCounts) {
      const slug = ENTITY_ENUM_TO_SLUG[row.entityType];
      const ids = allItems.filter((i) => i.entityType === row.entityType).map((i) => i.entityId);
      const resolved = await this._campaignItemResolver.resolveBatch(organizationId, row.entityType, ids);
      itemInventory[slug] = Array.from(resolved.values()).map((r) => ({ ...r, entityType: slug }));
    }

    const integrationIds = [
      ...new Set([
        ...posts.map((post) => post.integrationId).filter(Boolean),
        ...allItems
          .filter((item) => item.entityType === 'INTEGRATION')
          .map((item) => item.entityId),
      ]),
    ];
    const goalWindow = resolveCampaignGoalWindow(
      campaign.startDate,
      campaign.endDate,
    );
    const goalsList = Array.isArray(campaign.goals) ? campaign.goals : [];
    const hasGoal = (metric: string) =>
      goalsList.some((goal: any) => goal?.metric === metric);
    const followerGrowth = goalWindow && hasGoal('followers') && integrationIds.length
      ? await this._analyticsService.getFollowerGrowth(
          organizationId,
          integrationIds,
          goalWindow.from,
          goalWindow.to,
        )
      : 0;
    const analyticsMetrics = new Set([
      'impressions', 'reach', 'likes', 'comments', 'shares', 'saves',
      'engagement_rate', 'video_views',
    ]);
    let goalAnalytics = analytics as CampaignGoalAnalytics | undefined;
    if (
      goalWindow &&
      goalsList.some((goal: any) => analyticsMetrics.has(goal?.metric)) &&
      !goalAnalytics?.kpis
    ) {
      try {
        goalAnalytics = await this._analyticsService.getOverview(
          { id: organizationId } as any,
          dayjs.utc(goalWindow.from).format('YYYY-MM-DD'),
          dayjs.utc(goalWindow.to).format('YYYY-MM-DD'),
          [],
          false,
          { campaignIds: [id] },
        );
      } catch {
        goalAnalytics = undefined;
      }
    }
    const [datedClickTotal, publishedPostCount] = await Promise.all([
      goalWindow && hasGoal('clicks')
        ? this._campaignsRepository.getCampaignClickTotal(
            id,
            organizationId,
            goalWindow.from,
            goalWindow.to,
          )
        : 0,
      goalWindow && hasGoal('posts')
        ? this._campaignsRepository.getPublishedPostCount(
            id,
            organizationId,
            goalWindow.from,
            goalWindow.to,
          )
        : undefined,
    ]);
    const goals = computeGoalProgress(
      campaign.goals,
      engagement,
      stateCounts,
      datedClickTotal,
      followerGrowth,
      goalAnalytics,
      publishedPostCount,
      goalWindow !== null,
    );

    // Share tokens are internal-only; never let them leak through report exports.
    const { shareToken: _shareToken, shareEnabled: _shareEnabled, ...campaignForReport } = campaign;

    return {
      campaign: campaignForReport,
      engagement: { ...engagement, clickTotal },
      posts,
      channelBreakdown,
      itemInventory,
      goals,
      ...(analytics ? { analytics } : {}),
    };
  }

  async toJson(id: string, organizationId: string, analytics?: CampaignReportAnalytics) {
    return this.buildReport(id, organizationId, analytics);
  }

  async toPublicJson(token: string, analytics?: CampaignReportAnalytics) {
    const campaign = await this._campaignsRepository.findByShareToken(token);
    if (!campaign || !campaign.shareEnabled) {
      throw new Error('Campaign not found');
    }
    const full = await this.buildReport(campaign.id, campaign.organizationId);

    // Strip internal/sensitive fields from the public-facing report.
    const sanitizeItem = (item: any) => ({
      name: item.name,
      entityType: item.entityType,
      subtitle: item.subtitle,
    });

    return {
      campaign: {
        id: campaign.id,
        name: campaign.name,
        color: campaign.color,
        description: campaign.description,
        startDate: campaign.startDate,
        endDate: campaign.endDate,
      },
      engagement: full.engagement,
      goals: full.goals,
      posts: full.posts.map((p) => ({
        title: p.title,
        content: p.content,
        state: p.state,
        publishDate: p.publishDate,
        lastViews: p.lastViews,
        lastLikes: p.lastLikes,
        lastComments: p.lastComments,
        integration: { name: p.integration?.name },
      })),
      // Public reports are id-free: keep the display name + aggregates, drop
      // the internal integration identity used to keep same-named channels
      // distinct during aggregation.
      channelBreakdown: full.channelBreakdown.map(
        ({ integrationId: _integrationId, ...channel }) => channel
      ),
      itemInventory: Object.fromEntries(
        Object.entries(full.itemInventory).map(([type, items]) => [
          type,
          items.map(sanitizeItem),
        ])
      ),
      // Explicit analytics whitelist (3.4 / R2.3): only the trend series, the
      // per-channel display name + provider identifier + KPIs, and the window —
      // never an integrationId, a picture, or any internal campaign field.
      // Mirrors AnalyticsShareService.buildPublicReport's byChannel whitelist.
      ...(analytics
        ? {
            analytics: {
              series: analytics.series,
              byChannel: analytics.byChannel.map((c: any) => ({
                name: c.name,
                identifier: c.identifier,
                kpis: c.kpis,
              })),
              window: analytics.window,
            },
          }
        : {}),
    };
  }

  async toCsv(id: string, organizationId: string): Promise<string> {
    const report = await this.buildReport(id, organizationId);
    const rows = report.posts.map((p) => ({
      id: p.id,
      title: p.title || p.content?.slice(0, 100) || '',
      channel: p.integration?.name || '',
      state: p.state,
      publishDate: p.publishDate?.toISOString?.() || p.publishDate,
      views: p.lastViews || 0,
      likes: p.lastLikes || 0,
      comments: p.lastComments || 0,
    }));

    const headers = ['id', 'title', 'channel', 'state', 'publishDate', 'views', 'likes', 'comments'];
    const lines = [headers.join(','), ...rows.map((r) => headers.map((h) => sanitizeCsvCell((r as any)[h])).join(','))];
    return lines.join('\n');
  }

  async toPdf(id: string, organizationId: string): Promise<Buffer> {
    const report = await this.buildReport(id, organizationId);
    const html = campaignReportHtml(report);

    const puppeteer = (await import('puppeteer')).default;

    // Only disable Chromium's sandbox in CI/container environments where a real
    // user namespace is unavailable. Production defaults to sandboxed mode.
    const disableSandbox =
      process.env.CI === 'true' || process.env.PUPPETEER_DISABLE_SANDBOX === 'true';
    const args = [
      ...(disableSandbox
        ? ['--no-sandbox', '--disable-setuid-sandbox']
        : []),
      '--disable-dev-shm-usage',
    ];

    const browser = await puppeteer.launch({
      headless: true,
      args,
    });
    try {
      const page = await browser.newPage();
      // puppeteer 25: setContent() no longer accepts networkidle0 (it cannot
      // observe network state during a content write); load + explicit idle wait
      // preserves the old semantics. pdf() now returns Uint8Array — wrap for the
      // Buffer contract.
      await page.setContent(html, { waitUntil: 'load' });
      await page.waitForNetworkIdle();
      return Buffer.from(await page.pdf({ format: 'A4', printBackground: true }));
    } finally {
      await browser.close();
    }
  }

  /**
   * Compose campaign analytics (post-snapshot trend + per-channel breakdown) for
   * a report. Non-fatal: a failure yields `undefined` so the caller can build a
   * report without the analytics block rather than failing the whole request.
   */
  async computeAnalytics(
    organizationId: string,
    campaignId: string
  ): Promise<CampaignReportAnalytics | undefined> {
    try {
      const campaign = await this._campaignsRepository.findById(
        campaignId,
        organizationId
      );
      if (!campaign) {
        return undefined;
      }
      const window = resolveCampaignGoalWindow(
        campaign.startDate,
        campaign.endDate,
      );
      if (!window) return undefined;
      // The report's analytics window is derived from stored campaign dates, so
      // there is no caller-supplied query to reject. Clamp it to the shared
      // MAX_RANGE_DAYS cap here — formatting in UTC so the day boundary does not
      // shift with the server time zone — and report the window actually used.
      const { from, to } = clampWindowToCap(
        dayjs.utc(window.from).format('YYYY-MM-DD'),
        dayjs.utc(window.to).format('YYYY-MM-DD'),
      );
      const overview = await this._analyticsService.getOverview(
        { id: organizationId } as any,
        from,
        to,
        [],
        false,
        { campaignIds: [campaignId] }
      );
      return {
        series: overview.series,
        byChannel: overview.byChannel,
        kpis: overview.kpis,
        derived: overview.derived,
        window: { from, to },
      };
    } catch {
      return undefined;
    }
  }

  /**
   * Build and dispatch a campaign report in the requested format.
   * `res` is required for csv/pdf downloads; json returns the body directly.
   */
  async dispatchReport(
    id: string,
    organizationId: string,
    format: 'json' | 'csv' | 'pdf',
    res?: Response
  ): Promise<any> {
    if (format === 'csv') {
      const csv = await this.toCsv(id, organizationId);
      if (res) {
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="campaign-${id}.csv"`
        );
      }
      return csv;
    }

    if (format === 'pdf') {
      const pdf = await this.toPdf(id, organizationId);
      if (res) {
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="campaign-${id}.pdf"`
        );
      }
      return pdf;
    }

    const analytics = await this.computeAnalytics(organizationId, id);
    return this.toJson(id, organizationId, analytics);
  }
}
