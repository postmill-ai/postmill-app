import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpException,
  Logger,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { AuditService } from '@postmill-ai/nestjs-libraries/database/prisma/audit/audit.service';
import { GetUserFromRequest, GetActorFromRequest } from '@postmill-ai/nestjs-libraries/user/user.from.request';
import { sign } from 'jsonwebtoken';
import { Organization, User } from '@prisma/client';
import { SubscriptionService } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import { GetOrgFromRequest } from '@postmill-ai/nestjs-libraries/user/org.from.request';
import { PaymentsService } from '@postmill-ai/nestjs-libraries/payments/payments.service';
import { Response, Request } from 'express';
import { AuthService } from '@postmill-ai/backend/services/auth/auth.service';
import { OrganizationService } from '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.service';
import { getCookieUrlFromDomain } from '@postmill-ai/helpers/subdomain/subdomain.management';
import { isNotSecuredDev } from '@postmill-ai/helpers/utils/not.secured';
import {
  pricing,
  SELF_HOST_PLAN,
} from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/pricing';
import { mergeEffectiveLimits } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/effective.limits';
import { isSubscriptionLive } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.liveness';

import { ApiTags } from '@nestjs/swagger';
import { UsersService } from '@postmill-ai/nestjs-libraries/database/prisma/users/users.service';
import { CampaignsService } from '@postmill-ai/nestjs-libraries/database/prisma/campaigns/campaigns.service';
import { DeletionService } from '@postmill-ai/nestjs-libraries/database/prisma/users/deletion.service';
import { DataExportService } from '@postmill-ai/nestjs-libraries/database/prisma/users/data-export.service';
import { UserDetailDto } from '@postmill-ai/nestjs-libraries/dtos/users/user.details.dto';
import { UserPreferredLanguageDto } from '@postmill-ai/nestjs-libraries/dtos/users/user-preferred-language.dto';

import { ChangePasswordDto } from '@postmill-ai/nestjs-libraries/dtos/users/change-password.dto';
import { HttpForbiddenException } from '@postmill-ai/nestjs-libraries/services/exception.filter';
import { RealIP } from 'nestjs-real-ip';
import { UserAgent } from '@postmill-ai/nestjs-libraries/user/user.agent';
import { TrackEnum } from '@postmill-ai/nestjs-libraries/user/track.enum';
import { TrackService } from '@postmill-ai/nestjs-libraries/track/track.service';
import { makeId } from '@postmill-ai/nestjs-libraries/services/make.is';
import crypto from 'crypto';
import { billingEnabled } from '@postmill-ai/helpers/billing/payments.env';

@ApiTags('User')
@Controller('/user')
export class UsersController {
  private readonly _logger = new Logger(UsersController.name);
  constructor(
    private _subscriptionService: SubscriptionService,
    private _payments: PaymentsService,
    private _authService: AuthService,
    private _orgService: OrganizationService,
    private _userService: UsersService,
    private _campaignsService: CampaignsService,
    private _trackService: TrackService,
    private _auditService: AuditService,
    private _deletionService: DeletionService,
    private _dataExportService: DataExportService
  ) {}

  private _currentSessionId(req: Request) {
    return this._authService.getCurrentSessionId(
      (req.headers.auth || req.cookies?.auth) as string | undefined,
      req.cookies?.refresh_token
    );
  }

  @Get('/agent-media-sso')
  async getAgentMediaSsoUrl(
    @GetUserFromRequest() user: User,
    @GetOrgFromRequest() organization: Organization
  ) {
    if (!process.env.AGENT_MEDIA_SSO_KEY) {
      // Degrade gracefully when the optional integration isn't configured (#11):
      // the client checks `data.url` and no-ops on null, so a 200 + null URL avoids
      // a spurious 400/console error instead of throwing.
      return { url: null };
    }

    const token = sign(
      { id: organization.id, displayName: organization.name },
      process.env.AGENT_MEDIA_SSO_KEY
    );

    return { url: `https://agent-media.ai/sso/${token}` };
  }

  @Get('/self')
  async getSelf(
    @GetUserFromRequest() user: User,
    @GetOrgFromRequest() organization: Organization,
    @Req() req: Request
  ) {
    if (!organization) {
      throw new HttpForbiddenException();
    }

    const impersonate = req.cookies.impersonate || req.headers.impersonate;
    const profile = await this._userService.getProfileByUserId(user.id);
    const org = organization as any;
    const billingIsEnabled = billingEnabled();
    // The request-scoped org.subscription select is intentionally narrow (no
    // extra*/limitOverrides) — fetch the full row so the effective channel
    // limit includes add-ons and super-admin overrides.
    const subscription = !billingIsEnabled
      ? null
      : await this._subscriptionService.getSubscriptionByOrganizationId(
          organization.id
        );
    // A lapsed row (dunning grace over, or more than 24h past `cancelAt`) no
    // longer entitles the org: the gates enforce STARTER through the same
    // resolver, so the client must not show the paid tier or its channel cap.
    const liveSubscription = isSubscriptionLive(subscription)
      ? subscription
      : null;
    const tier = !billingIsEnabled
      ? org?.subscription?.subscriptionTier || SELF_HOST_PLAN
      : liveSubscription?.subscriptionTier || 'STARTER';
    // The first-purchase paywall keys on this rather than on `tier`: with
    // billing on, an org with no live Subscription row still reports the
    // STARTER fallback (the server quota gates depend on it) but has no plan.
    // Billing off is the self-hosted case and never gates the workspace.
    const hasLivePlan = !billingIsEnabled || !!liveSubscription;
    // @ts-ignore
    return {
      ...user,
      orgId: organization.id,
      // @ts-ignore
      totalChannels: !billingEnabled()
        ? 10000
        : mergeEffectiveLimits(
            pricing[tier] ?? pricing.STARTER,
            liveSubscription
          ).channel,
      // @ts-ignore
      tier,
      hasLivePlan,
      // @ts-ignore
      role: org?.users[0]?.roleId,
      // @ts-ignore
      isLifetime: !!org?.subscription?.isLifetime,
      admin: !!user.isSuperAdmin,
      impersonate: !!impersonate,
      isTrailing: !billingEnabled() ? false : organization?.isTrailing,
      allowTrial: organization?.allowTrial,
      streakSince: organization?.streakSince || null,
      setupCompleted: !!organization?.setupCompletedAt,
      profile: profile ? {
        name: profile.name,
        lastName: profile.lastName,
        bio: profile.bio,
        avatarUrl: profile.avatarUrl,
        timezone: profile.timezone,
        preferredLanguage: profile.preferredLanguage,
        pictureId: profile.pictureId,
        picture: profile.picture || null,
      } : null,
    };
  }

  @Get('/personal')
  async getPersonalInformation(@GetUserFromRequest() user: User) {
    return this._userService.getPersonal(user.id);
  }

  @Get('/impersonate')
  async getImpersonate(
    @GetUserFromRequest() user: User,
    @Query('name') name: string
  ) {
    if (!user.isSuperAdmin) {
      throw new HttpException('Unauthorized', 400);
    }

    return this._userService.getImpersonateUser(name);
  }

  @Post('/impersonate')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  async setImpersonate(
    @GetUserFromRequest() user: User,
    @GetOrgFromRequest() organization: Organization,
    @Body('id') id: string,
    @Res({ passthrough: true }) response: Response
  ) {
    if (!user.isSuperAdmin) {
      throw new HttpException('Unauthorized', 400);
    }

    response.cookie('impersonate', id, {
      domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
      ...(!isNotSecuredDev(process.env)
        ? {
            secure: true,
            httpOnly: true,
            sameSite: 'none',
          }
        : {}),
      // Short-lived impersonation session (B5): 24h, not the 365-day cookie.
      expires: new Date(Date.now() + 1000 * 60 * 60 * 24),
    });

    // Audit the privileged action (B4): actor super-admin + impersonated target + org.
    try {
      await this._auditService.create({
        organizationId: organization.id,
        userId: user.id,
        action: 'user.impersonate',
        entity: 'user',
        entityId: id,
        details: JSON.stringify({ targetUserId: id, actorUserId: user.id }),
      });
    } catch (err) {
      this._logger.warn(`Failed to audit impersonation: ${(err as any)?.message}`);
    }

    if (isNotSecuredDev(process.env)) {
      response.header('impersonate', id);
    }
  }

  @Post('/personal')
  async changePersonal(
    @GetUserFromRequest() user: User,
    @GetOrgFromRequest() org: Organization,
    @Body() body: UserDetailDto
  ) {
    return this._userService.changePersonal(user.id, org.id, body);
  }

  @Post('/preferred-language')
  async changePreferredLanguage(
    @GetUserFromRequest() user: User,
    @Body() body: UserPreferredLanguageDto
  ) {
    await this._userService.changePreferredLanguage(user.id, body.preferredLanguage);
    return { success: true, preferredLanguage: body.preferredLanguage };
  }

  @Post('/email-verification')
  @Throttle({ default: { limit: 3, ttl: 60000 } })
  async requestEmailVerification(@GetActorFromRequest() actor: User) {
    return this._authService.requestEmailVerification(actor);
  }

  @Post('/change-password')
  async changePassword(
    @GetActorFromRequest() actor: User,
    @Body() body: ChangePasswordDto,
    @Req() req: Request
  ) {
    const currentSessionId = await this._authService.getCurrentSessionId(
      (req.headers.auth || req.cookies.auth) as string,
      req.cookies?.refresh_token
    );
    await this._userService.changePassword(
      actor.id,
      body.currentPassword,
      body.newPassword,
      currentSessionId
    );
    return { success: true };
  }

  @Get('/subscription')
  async getSubscription(@GetOrgFromRequest() organization: Organization) {
    const subscription =
      await this._subscriptionService.getSubscriptionByOrganizationId(
        organization.id
      );

    return subscription ? { subscription } : { subscription: undefined };
  }

  @Get('/subscription/tiers')
  // Pricing tiers are public, identical for every user — gating on ADMIN made the
  // Billing page 401 for non-admins (#20). Keep auth-only (no per-section policy).
  async tiers() {
    return this._payments.getPackages();
  }

  @Post('/join-org')
  @HttpCode(200)
  async joinOrg(
    @GetUserFromRequest() user: User,
    @Body('org') org: string
  ) {
    const getOrgFromCookie = this._authService.getOrgFromCookie(org);

    if (!getOrgFromCookie) {
      return { id: null };
    }

    const addedOrg = await this._orgService.addUserToOrg(
      user.id,
      getOrgFromCookie.id,
      getOrgFromCookie.orgId,
      getOrgFromCookie.role,
      getOrgFromCookie.roleId,
    );

    return {
      id: typeof addedOrg !== 'boolean' ? addedOrg.organizationId : null,
    };
  }

  @Get('/organizations')
  async getOrgs(@GetUserFromRequest() user: User) {
    // Guard `users[0]`: an org row with an empty `users` relation would throw
    // here → 500 → the frontend org selector receives a non-array error body
    // and crashes the whole tree (white screen on every page). Treat a missing
    // membership row as not-disabled rather than 500ing.
      return (await this._orgService.getOrgsByUserId(user.id)).filter(
      (f) => !f.users?.[0]?.disabled
    );
  }

  @Post('/change-org')
  changeOrg(
    @Body('id') id: string,
    @Res({ passthrough: true }) response: Response
  ) {
    response.cookie('showorg', id, {
      domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
      ...(!isNotSecuredDev(process.env)
        ? {
            secure: true,
            httpOnly: true,
            sameSite: 'none',
          }
        : {}),
      expires: new Date(Date.now() + 1000 * 60 * 60 * 24 * 365),
    });

    if (isNotSecuredDev(process.env)) {
      response.header('showorg', id);
    }

    response.status(200).send();
  }

  @Post('/logout')
  async logout(
    @GetActorFromRequest() actor: User,
    @GetUserFromRequest() user: User,
    @Req() req: Request,
    @Res({ passthrough: true }) response: Response
  ) {
    // During super-admin impersonation `req.user` is the target. Revoking
    // `user.id` would sign the customer out of every device, so session
    // revocation is always scoped to the authenticated actor. When the caller
    // is impersonating, only the actor's current session is revoked (the
    // refresh token cookie belongs to the administrator); a non-impersonated
    // logout keeps the existing all-session behaviour.
    const impersonating = actor.id !== user.id;
    const revokedCurrent =
      impersonating &&
      (await this.revokeCurrentSession(actor.id, req.cookies?.refresh_token));

    if (!revokedCurrent) {
      await this._authService.revokeAllSessions(actor.id);
    }

    response.header('logout', 'true');
    response.cookie('auth', '', {
      domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
      ...(!isNotSecuredDev(process.env)
        ? {
            secure: true,
            httpOnly: true,
            sameSite: 'none',
          }
        : {}),
      maxAge: -1,
      expires: new Date(0),
    });

    response.cookie('showorg', '', {
      domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
      ...(!isNotSecuredDev(process.env)
        ? {
            secure: true,
            httpOnly: true,
            sameSite: 'none',
          }
        : {}),
      maxAge: -1,
      expires: new Date(0),
    });

    response.cookie('impersonate', '', {
      domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
      ...(!isNotSecuredDev(process.env)
        ? {
            secure: true,
            httpOnly: true,
            sameSite: 'none',
          }
        : {}),
      maxAge: -1,
      expires: new Date(0),
    });

    response.cookie('refresh_token', '', {
      domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
      ...(!isNotSecuredDev(process.env)
        ? {
            secure: true,
            httpOnly: true,
            sameSite: 'none',
          }
        : {}),
      maxAge: -1,
      expires: new Date(0),
    });

    response.status(200).send();
  }

  /**
   * Revoke exactly the session behind the supplied refresh token, but only if
   * it belongs to `userId`. Returns false when the token is missing or does not
   * resolve to that account so callers can fall back to a safe actor-scoped
   * revocation.
   */
  private async revokeCurrentSession(userId: string, refreshToken?: string) {
    if (!refreshToken) {
      return false;
    }

    const tokenHash = crypto
      .createHash('sha256')
      .update(refreshToken)
      .digest('hex');
    const session = await this._authService.getSessionByTokenHash(tokenHash);
    if (!session || session.userId !== userId) {
      return false;
    }

    await this._authService.revokeSession(userId, session.id);
    return true;
  }

  // Read-only team-member profile. Tenant-guarded: only resolves a user who is a
  // member of the requester's org (getMemberProfile returns null otherwise).
  @Get('/profile/:userId')
  async memberProfile(
    @GetOrgFromRequest() org: Organization,
    @Param('userId') userId: string
  ) {
    const member = await this._orgService.getMemberProfile(org.id, userId);
    if (!member) {
      throw new NotFoundException('Member not found');
    }
    const profile = member.user.profile;
    const fullName = [profile?.name, profile?.lastName]
      .filter(Boolean)
      .join(' ')
      .trim();
    const campaignsCreated = await this._campaignsService.countCreatedBy(
      org.id,
      userId
    );
    // NOTE: email is deliberately omitted — unlike the policy-gated team list,
    // this route is available to any org member (via the "Created by" link), so
    // it must not broaden PII (email) visibility past the team-list role boundary.
    return {
      id: member.user.id,
      name: fullName || null,
      bio: profile?.bio || null,
      avatarUrl: profile?.avatarUrl || profile?.picture?.path || null,
      role: member.roleRef?.name || member.roleRef?.key || null,
      joinedAt: member.createdAt,
      campaignsCreated,
    };
  }

  @Get('/sessions')
  async getSessions(@GetActorFromRequest() actor: User, @Req() req: Request) {
    return this._authService.getUserSessions(
      actor.id,
      await this._currentSessionId(req)
    );
  }

  @Post('/sessions/:id/revoke')
  async revokeSession(
    @GetActorFromRequest() actor: User,
    @Param('id') id: string
  ) {
    await this._authService.revokeSession(actor.id, id);
    return { success: true };
  }

  @Post('/sessions/revoke-all')
  async revokeAllSessions(
    @GetActorFromRequest() actor: User,
    @Req() req: Request
  ) {
    await this._authService.revokeAllSessions(
      actor.id,
      await this._currentSessionId(req)
    );
    return { success: true };
  }

  @Post('/t')
  async trackEvent(
    @Res({ passthrough: true }) res: Response,
    @Req() req: Request,
    @GetUserFromRequest() user: User,
    @RealIP() ip: string,
    @UserAgent() userAgent: string,
    @Body()
    body: { tt: TrackEnum; fbclid: string; additional: Record<string, any> }
  ) {
    const uniqueId = req?.cookies?.track || makeId(10);
    const fbclid = req?.cookies?.fbclid || body.fbclid;
    await this._trackService.track(
      uniqueId,
      ip,
      userAgent,
      body.tt,
      body.additional,
      fbclid,
      user
    );
    if (!req.cookies.track) {
      res.cookie('track', uniqueId, {
        domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
        ...(!isNotSecuredDev(process.env)
          ? {
              secure: true,
              httpOnly: true,
              sameSite: 'none',
            }
          : {}),
        expires: new Date(Date.now() + 1000 * 60 * 60 * 24 * 365),
      });
    }

    res.status(200).json({
      track: uniqueId,
    });
  }

  // GDPR data-access export (I2): the requesting user's own identity/profile + their
  // current org's posts/comments/files metadata. Auth-only + throttled.
  @Get('/me/export')
  @Throttle({ default: { limit: 3, ttl: 60000 } })
  async exportMyData(
    @GetUserFromRequest() user: User,
    @GetOrgFromRequest() organization: Organization,
    @Res({ passthrough: true }) res: Response
  ) {
    if (!organization) {
      throw new HttpForbiddenException();
    }
    const data = await this._dataExportService.exportUserData(
      user.id,
      organization.id
    );
    res.header(
      'Content-Disposition',
      `attachment; filename="postmill-export-${user.id}.json"`
    );
    return data;
  }

  // GDPR erasure (I1): self-service account deletion. Deletes the user, the orgs they
  // solely own, and all owned children. Auth-only (self) + tight throttle.
  @Delete('/me')
  @Throttle({ default: { limit: 3, ttl: 60000 } })
  async deleteMe(
    @GetActorFromRequest() actor: User,
    @GetUserFromRequest() user: User,
    @Res({ passthrough: true }) response: Response
  ) {
    // During super-admin impersonation `req.user` resolves to the target, so
    // deleting `user.id` would permanently erase the customer's account and
    // their solely-owned orgs. Account erasure is an explicit admin action:
    // the administrator must end impersonation and delete the account as
    // themselves (or through a dedicated admin flow).
    if (actor.id !== user.id) {
      throw new ForbiddenException(
        'End impersonation before deleting an account.'
      );
    }

    await this._deletionService.deleteUser(user.id);

    // Clear the auth/session cookies — the account no longer exists.
    for (const name of ['auth', 'showorg', 'impersonate', 'refresh_token']) {
      response.cookie(name, '', {
        domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
        ...(!isNotSecuredDev(process.env)
          ? { secure: true, httpOnly: true, sameSite: 'none' }
          : {}),
        maxAge: -1,
        expires: new Date(0),
      });
    }
    response.header('logout', 'true');
    return { success: true };
  }
}
