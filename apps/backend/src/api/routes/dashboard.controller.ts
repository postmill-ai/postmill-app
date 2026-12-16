import {
  Controller,
  Get,
  Post,
  Query,
  UnauthorizedException,
  ParseIntPipe,
  DefaultValuePipe,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { GetOrgFromRequest } from '@postmill-ai/nestjs-libraries/user/org.from.request';
import { GetUserFromRequest } from '@postmill-ai/nestjs-libraries/user/user.from.request';
import {
  DashboardService,
  DashboardSummaryResponse,
  AttentionKind,
  PlanUsageSnapshot,
} from '@postmill-ai/nestjs-libraries/dashboard/dashboard.service';
import { DashboardBriefService } from '@postmill-ai/nestjs-libraries/dashboard/dashboard-brief.service';
import { MediaJobsQueryDto } from '@postmill-ai/nestjs-libraries/dtos/dashboard/media-jobs.query.dto';
import { Organization, User } from '@prisma/client';
import { RequirePermission } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import { PermissionsService } from '@postmill-ai/backend/services/auth/permissions/permissions.service';
import { RolesService } from '@postmill-ai/nestjs-libraries/database/prisma/roles/roles.service';
import { billingEnabled } from '@postmill-ai/helpers/billing/payments.env';

const KIND_PERMISSION_MAP: Record<AttentionKind, string> = {
  'failed-posts': 'posts:read',
  'channel-health': 'posts:read',
  'pending-approvals': 'posts:update',
  'unread-comments': 'comments:read',
  'schedule-gaps': 'posts:read',
  budget: 'billing:read',
  'failed-media-jobs': 'media:read',
  anomalies: 'analytics:read',
};

const hasPermission = (
  user: User | undefined,
  permissions: Set<string>,
  resource: string,
  action: string,
) =>
  !!user?.isSuperAdmin ||
  permissions.has(`${resource}:${action}`) ||
  permissions.has(`${resource}:manage`);

const isValidTimezone = (timezone?: string | null): timezone is string => {
  if (!timezone) {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format();
    return true;
  } catch {
    return false;
  }
};

// "today" must come from the Settings zone; the profile zone is only a
// fallback for older clients that send no `?timezone=`.
const resolveTimezone = (requested?: string, profile?: string | null) => {
  if (isValidTimezone(requested)) {
    return requested;
  }
  if (isValidTimezone(profile)) {
    return profile;
  }
  return undefined;
};

@Controller('/dashboard')
export class DashboardController {
  constructor(
    private _dashboardService: DashboardService,
    private _permissionsService: PermissionsService,
    private _rolesService: RolesService,
    private _briefService: DashboardBriefService,
  ) {}

  @Get('/summary')
  async getSummary(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
  ): Promise<DashboardSummaryResponse> {
    if (!org?.id) {
      throw new UnauthorizedException();
    }

    const [summary, effective] = await Promise.all([
      this._dashboardService.getSummary(org, user),
      this._rolesService.getEffectivePermissions(org.id, user.id),
    ]);
    const permissions = new Set(effective?.permissions ?? []);

    return {
      ...summary,
      ...(hasPermission(user, permissions, 'posts', 'read')
        ? {}
        : {
            totalPosts: 0,
            scheduledPosts: 0,
            publishedNext7: 0,
            drafts: 0,
            upcomingPosts: [],
          }),
      ...(hasPermission(user, permissions, 'comments', 'read')
        ? {}
        : { commentUnreadCount: 0 }),
    };
  }

  @Get('/schedule')
  @RequirePermission('posts', 'read')
  async getSchedule(
    @GetOrgFromRequest() org: Organization,
    @Query('days', new DefaultValuePipe(7), ParseIntPipe) days: number,
    @Query('timezone') timezone?: string,
  ) {
    if (!org?.id) {
      throw new UnauthorizedException();
    }

    return this._dashboardService.getSchedule(
      org.id,
      Math.min(Math.max(days, 1), 30),
      timezone || 'UTC',
    );
  }

  @Get('/campaigns')
  @RequirePermission('posts', 'read')
  async getCampaigns(
    @GetOrgFromRequest() org: Organization,
    @Query('limit', new DefaultValuePipe(6), ParseIntPipe) limit: number,
  ) {
    if (!org?.id) {
      throw new UnauthorizedException();
    }

    return this._dashboardService.getCampaignSummaries(
      org.id,
      Math.min(Math.max(limit, 1), 50),
    );
  }

  @Get('/media-jobs')
  @RequirePermission('media', 'read')
  // Polled every 5s by the dashboard while a media job is active (720/h). The global
  // per-handler/per-org backstop (600/h) would eject the user mid-render; give it headroom.
  @Throttle({ default: { limit: 2000, ttl: 3600000 } })
  async getMediaJobs(
    @GetOrgFromRequest() org: Organization,
    @Query() query: MediaJobsQueryDto
  ) {
    if (!org?.id) {
      throw new UnauthorizedException();
    }

    // No params = the original 20-job payload the dashboard widget expects.
    return this._dashboardService.getMediaJobs(org.id, {
      limit: query.limit,
      status: query.status,
      provider: query.provider,
      cursor: query.cursor,
      designId: query.designId,
    });
  }

  @Get('/usage')
  @RequirePermission('billing', 'read')
  async getUsage(@GetOrgFromRequest() org: Organization) {
    if (!org?.id) {
      throw new UnauthorizedException();
    }

    if (!billingEnabled()) {
      return { billingEnabled: false };
    }

    const { subscription, options, byoStorageActive } =
      await this._permissionsService.getEffectiveLimits(org.id);

    return this._dashboardService.buildUsage(
      org,
      subscription,
      options,
      byoStorageActive
    );
  }

  @Get('/attention')
  async getAttention(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Query('timezone') requestedTimezone?: string,
  ) {
    if (!org?.id || !user?.id) {
      throw new UnauthorizedException();
    }

    const effective = await this._rolesService.getEffectivePermissions(
      org.id,
      user.id,
    );
    const permissions = new Set(effective?.permissions ?? []);
    const permittedKinds = (Object.keys(KIND_PERMISSION_MAP) as AttentionKind[]).filter(
      (kind) => {
        const [resource, action] = KIND_PERMISSION_MAP[kind].split(':');
        return hasPermission(user, permissions, resource, action);
      },
    );

    let planUsage: PlanUsageSnapshot | undefined;
    if (hasPermission(user, permissions, 'billing', 'read')) {
      const { subscription, options } =
        await this._permissionsService.getPackageOptions(org.id);
      planUsage = await this._dashboardService.buildPlanUsage(org, subscription, options);
    }

    const timezone = resolveTimezone(
      requestedTimezone,
      (user as any).profile?.timezone,
    );

    return this._dashboardService.getAttention(
      org.id,
      user.id,
      permittedKinds,
      planUsage,
      timezone,
    );
  }

  private async _getBriefAccess(org: Organization, user: User) {
    const effective = await this._rolesService.getEffectivePermissions(org.id, user.id);
    const permissions = new Set(effective?.permissions ?? []);
    const permittedKinds = (Object.keys(KIND_PERMISSION_MAP) as AttentionKind[]).filter(
      (kind) => {
        const [resource, action] = KIND_PERMISSION_MAP[kind].split(':');
        return hasPermission(user, permissions, resource, action);
      },
    );

    return {
      permittedKinds,
      canReadPosts: hasPermission(user, permissions, 'posts', 'read'),
    };
  }

  @Get('/brief')
  @RequirePermission('analytics', 'read')
  async getBrief(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Query('timezone') timezone?: string,
  ) {
    if (!org?.id || !user?.id) {
      throw new UnauthorizedException();
    }
    const access = await this._getBriefAccess(org, user);
    return this._briefService.getCachedBrief(org, user, access, timezone);
  }

  @Post('/brief')
  @RequirePermission('analytics', 'read')
  async generateBrief(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Query('timezone') timezone?: string,
  ) {
    if (!org?.id || !user?.id) {
      throw new UnauthorizedException();
    }

    const access = await this._getBriefAccess(org, user);

    let planUsage: PlanUsageSnapshot | undefined;
    if (access.permittedKinds.includes('budget')) {
      const { subscription, options } =
        await this._permissionsService.getPackageOptions(org.id);
      planUsage = await this._dashboardService.buildPlanUsage(org, subscription, options);
    }

    return this._briefService.generateBrief(
      org,
      user,
      access,
      planUsage,
      timezone,
    );
  }
}
