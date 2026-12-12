import { Controller, HttpCode, Post, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { Organization, User } from '@prisma/client';
import { getCookieUrlFromDomain } from '@postmill-ai/helpers/subdomain/subdomain.management';
import { OrganizationService } from '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.service';
import { GetOrgFromRequest } from '@postmill-ai/nestjs-libraries/user/org.from.request';
import { GetUserFromRequest } from '@postmill-ai/nestjs-libraries/user/user.from.request';

/**
 * Self-service membership exit (KAN-1566).
 *
 * Deliberately not RBAC-gated: every member may leave their own organization,
 * including roles without `members:manage` or `settings:read`. This controller
 * is therefore classified as self-scoped in the RBAC coverage test. The
 * service/repository still refuse the last enabled owner.
 */
@ApiTags('Settings')
@Controller('/settings/team')
export class LeaveOrganizationController {
  constructor(private _organizationService: OrganizationService) {}

  @Post('/leave')
  @HttpCode(200)
  async leaveOrganization(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Res({ passthrough: true }) response: Response
  ) {
    const result = await this._organizationService.leaveOrganization(org, user);

    // Point the dashboard session at the next active org (or clear it when this
    // was the last one) so the next request does not resolve to a membership
    // that no longer exists.
    const cookieOptions = {
      domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
      ...(!process.env.NOT_SECURED || process.env.NODE_ENV !== 'development'
        ? {
            secure: true,
            httpOnly: true,
            sameSite: 'none' as const,
          }
        : {}),
    };

    if (result.nextOrgId) {
      response.cookie('showorg', result.nextOrgId, {
        ...cookieOptions,
        expires: new Date(Date.now() + 1000 * 60 * 60 * 24 * 365),
      });
    } else {
      response.cookie('showorg', '', {
        ...cookieOptions,
        expires: new Date(0),
        maxAge: -1,
      });
    }

    if (process.env.NODE_ENV === 'development' && process.env.NOT_SECURED) {
      response.header('showorg', result.nextOrgId ?? '');
    }

    return result;
  }
}
