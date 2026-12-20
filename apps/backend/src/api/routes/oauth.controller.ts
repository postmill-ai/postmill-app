import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpException,
  HttpStatus,
  Post,
  Query,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { OAuthService } from '@postmill-ai/nestjs-libraries/database/prisma/oauth/oauth.service';
import { RolesService } from '@postmill-ai/nestjs-libraries/database/prisma/roles/roles.service';
import { clampConsentScopeToRole } from '@postmill-ai/nestjs-libraries/chat/mcp-scopes';
import { GetUserFromRequest } from '@postmill-ai/nestjs-libraries/user/user.from.request';
import { GetOrgFromRequest } from '@postmill-ai/nestjs-libraries/user/org.from.request';
import { User, Organization } from '@prisma/client';
import { AuthorizeOAuthQueryDto, ApproveOAuthDto } from '@postmill-ai/nestjs-libraries/dtos/oauth/authorize-oauth.dto';
import { TokenExchangeDto } from '@postmill-ai/nestjs-libraries/dtos/oauth/token-exchange.dto';

@ApiTags('OAuth')
@Controller('/oauth')
export class OAuthController {
  constructor(private _oauthService: OAuthService) {}

  @Get('/authorize')
  async authorize(@Query() query: AuthorizeOAuthQueryDto) {
    if (query.state !== undefined && typeof query.state !== 'string') {
      throw new BadRequestException('Invalid state');
    }
    const app = await this._oauthService.validateAuthorizationRequest(
      query.client_id,
      query.redirect_uri,
    );

    return {
      app: {
        name: app.name,
        description: app.description,
        picture: app.picture,
        clientId: app.clientId,
        redirectUrl: app.redirectUrl,
      },
      state: query.state,
    };
  }

  @Post('/token')
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  async token(@Body() body: TokenExchangeDto) {
    if (body.grant_type === 'refresh_token') {
      return this._oauthService.refreshAccessToken(
        body.refresh_token!,
        body.client_id,
        body.client_secret
      );
    }

    if (body.grant_type !== 'authorization_code') {
      throw new HttpException(
        { error: 'unsupported_grant_type' },
        HttpStatus.BAD_REQUEST
      );
    }

    return this._oauthService.exchangeCodeForToken(
      body.code!,
      body.client_id,
      body.client_secret,
      {
        redirectUri: body.redirect_uri,
        codeVerifier: body.code_verifier,
        scope: body.scope,
      },
    );
  }
}

@ApiTags('OAuth')
@Controller('/oauth')
export class OAuthAuthorizedController {
  constructor(
    private _oauthService: OAuthService,
    private _rolesService: RolesService
  ) {}

  @Post('/authorize')
  async approveOrDeny(
    @Body() body: ApproveOAuthDto,
    @GetUserFromRequest() user: User,
    @GetOrgFromRequest() org: Organization
  ) {
    const app = await this._oauthService.validateAuthorizationRequest(
      body.client_id,
      body.redirect_uri,
    );

    if (body.action === 'deny') {
      const redirectUrl = new URL(app.redirectUrl);
      redirectUrl.searchParams.set('error', 'access_denied');
      if (body.state) {
        redirectUrl.searchParams.set('state', body.state);
      }
      return { redirect: redirectUrl.toString() };
    }

    // Never persist a scope above the approving user's current role. Resolve
    // the effective role the same way RBAC does (including legacy roleless
    // memberships) and clamp through the shared MCP role ceiling.
    const effective = await this._rolesService.getEffectivePermissions(
      org.id,
      user.id,
    );
    if (!effective && !user.isSuperAdmin) {
      throw new ForbiddenException('Not a member of this organization');
    }
    const scope = clampConsentScopeToRole(
      body.scope,
      effective ? { key: effective.role, isSystem: effective.isSystem } : null,
      user.isSuperAdmin === true,
    );

    const code = await this._oauthService.createAuthorizationCode(
      app.id,
      user.id,
      org.id,
      {
        redirectUri: body.redirect_uri,
        codeChallenge: body.code_challenge,
        codeChallengeMethod: body.code_challenge_method,
        scope,
      },
    );

    const redirectUrl = new URL(body.redirect_uri || app.redirectUrl);
    redirectUrl.searchParams.set('code', code);
    if (body.state) {
      redirectUrl.searchParams.set('state', body.state);
    }
    return { redirect: redirectUrl.toString() };
  }
}
