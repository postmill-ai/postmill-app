import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpException,
  HttpStatus,
  Post,
  Query,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import { tmpdir } from 'os';
import * as path from 'path';
import * as fs from 'fs';
import {
  FEDERATION_AUDIENCE,
  FederationService,
} from '@postmill-ai/nestjs-libraries/database/prisma/federation/federation.service';
import { GetUserFromRequest } from '@postmill-ai/nestjs-libraries/user/user.from.request';
import { GetOrgFromRequest } from '@postmill-ai/nestjs-libraries/user/org.from.request';
import { stripBearerScheme } from '@postmill-ai/helpers/utils/bearer.scheme';
import { User, Organization } from '@prisma/client';
import {
  AuthorizeFederationQueryDto,
  ApproveFederationDto,
} from '@postmill-ai/nestjs-libraries/dtos/federation/authorize-federation.dto';
import { TokenFederationDto } from '@postmill-ai/nestjs-libraries/dtos/federation/token-federation.dto';
import {
  DESIGN_IMPORT_MAX_BYTES,
  DesignImportValidationPipe,
} from '@postmill-ai/nestjs-libraries/upload/design-import.validation';
import { TempUploadCleanupInterceptor } from '@postmill-ai/nestjs-libraries/upload/temp-upload-cleanup.interceptor';

// Disk-spooled template installs (bundled .pdesign files can reach 1 GB) —
// same pattern as the design import route in design.controller.ts.
const TMP_UPLOAD_DIR = path.join(tmpdir(), 'postmill-uploads');
try { fs.mkdirSync(TMP_UPLOAD_DIR, { recursive: true }); } catch {}

@ApiTags('Federation')
@Controller('/.well-known')
export class FederationDiscoveryController {
  constructor(private _federationService: FederationService) {}

  @Get('/postmill-identity')
  @ApiOperation({
    summary: 'Postmill ID discovery document (endpoints, JWKS URI, scopes)',
  })
  discovery() {
    return this._federationService.getDiscoveryDocument();
  }
}

@ApiTags('Federation')
@Controller('/federation')
export class FederationController {
  constructor(private _federationService: FederationService) {}

  @Get('/jwks')
  @ApiOperation({ summary: 'Public JWKS used to verify federation id_tokens' })
  jwks() {
    return this._federationService.getJwks();
  }

  @Get('/authorize')
  @ApiOperation({
    summary: 'Validate a federation authorize request (consent screen metadata)',
  })
  authorize(@Query() query: AuthorizeFederationQueryDto) {
    if (query.state !== undefined && typeof query.state !== 'string') {
      throw new BadRequestException('Invalid state');
    }
    this._federationService.validateAuthorizeRequest(query.redirect_uri);

    return {
      client: {
        name: 'Postmill Template Store',
        audience: FEDERATION_AUDIENCE,
        redirectUri: query.redirect_uri,
      },
      state: query.state,
    };
  }

  @Post('/token')
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  @ApiOperation({
    summary: 'Exchange a federation authorization code (public client, PKCE only)',
  })
  token(@Body() body: TokenFederationDto) {
    if (body.grant_type !== 'authorization_code') {
      throw new HttpException(
        { error: 'unsupported_grant_type' },
        HttpStatus.BAD_REQUEST
      );
    }

    return this._federationService.exchangeCode(
      body.code,
      body.redirect_uri,
      body.code_verifier
    );
  }

  // GET and POST are separate handlers on purpose: a stacked @Get+@Post on one
  // method is inert — decorators apply bottom-up and the second overwrites
  // METHOD_METADATA — so it would read as supported while 404ing. OIDC Core
  // 5.3 requires the UserInfo endpoint to support both methods.
  @Get('/userinfo')
  @ApiOperation({ summary: 'Scope-gated identity claims for a posf_ access token' })
  async userinfoGet(@Headers('authorization') authorization?: string) {
    return this.userinfo(authorization);
  }

  @Post('/userinfo')
  @ApiOperation({ summary: 'Scope-gated identity claims for a posf_ access token' })
  async userinfoPost(@Headers('authorization') authorization?: string) {
    return this.userinfo(authorization);
  }

  private async userinfo(authorization?: string) {
    const token = stripBearerScheme(authorization);
    if (!token || !token.startsWith('posf_')) {
      throw new HttpException(
        { error: 'invalid_token' },
        HttpStatus.UNAUTHORIZED
      );
    }

    const info = await this._federationService.getUserInfo(token);
    if (!info) {
      throw new HttpException(
        { error: 'invalid_token' },
        HttpStatus.UNAUTHORIZED
      );
    }
    return info;
  }

  /**
   * Install a `.pdesign` template (or raw DesignerDoc .json) into the token's
   * org as a new design. Bearer `posf_` token with the `templates:install`
   * scope — the first write-capable federation route, so it is throttled like
   * the token endpoint and the upload goes through the same sniffing/1 GB
   * disk-spooled validation as the in-app design import. The pipe is bound to
   * the FILE param only (see files.controller.pipes.spec.ts).
   */
  @Post('/install-template')
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  @ApiOperation({
    summary:
      'Install a .pdesign template into the granting org (Bearer posf_ token, templates:install scope)',
  })
  @UseInterceptors(FileInterceptor('file', {
    storage: diskStorage({ destination: TMP_UPLOAD_DIR }),
    limits: { fileSize: DESIGN_IMPORT_MAX_BYTES },
  }), TempUploadCleanupInterceptor)
  async installTemplate(
    @Headers('authorization') authorization: string | undefined,
    @UploadedFile(new DesignImportValidationPipe()) file: Express.Multer.File,
  ) {
    try {
      const token = stripBearerScheme(authorization);
      if (!token || !token.startsWith('posf_')) {
        throw new HttpException(
          { error: 'invalid_token' },
          HttpStatus.UNAUTHORIZED
        );
      }

      return await this._federationService.installTemplate(token, file);
    } finally {
      // The temp spool file is always removed, success or failure.
      if (file?.path) { try { await fs.promises.unlink(file.path); } catch { /* best-effort */ } }
    }
  }
}

@ApiTags('Federation')
@Controller('/federation')
export class FederationAuthorizedController {
  constructor(private _federationService: FederationService) {}

  /**
   * Approve or deny a federation consent request. Deny stays available to
   * every authenticated member; approving `templates:install` is additionally
   * gated in FederationService on the member's current media:create/media:manage
   * (identity-only sign-in must remain usable by read-only members).
   */
  @Post('/authorize')
  @ApiOperation({ summary: 'Approve or deny a federation consent request' })
  async approveOrDeny(
    @Body() body: ApproveFederationDto,
    @GetUserFromRequest() user: User,
    @GetOrgFromRequest() org: Organization
  ) {
    this._federationService.validateAuthorizeRequest(body.redirect_uri);

    const redirectUrl = new URL(body.redirect_uri);
    if (body.action === 'deny') {
      redirectUrl.searchParams.set('error', 'access_denied');
      if (body.state) {
        redirectUrl.searchParams.set('state', body.state);
      }
      return { redirect: redirectUrl.toString() };
    }

    const code = await this._federationService.createAuthorizationCode(
      user.id,
      org.id,
      {
        redirectUri: body.redirect_uri,
        codeChallenge: body.code_challenge,
        codeChallengeMethod: body.code_challenge_method,
        nonce: body.nonce,
        scope: body.scope,
        isSuperAdmin: user.isSuperAdmin,
      }
    );

    redirectUrl.searchParams.set('code', code);
    if (body.state) {
      redirectUrl.searchParams.set('state', body.state);
    }
    return { redirect: redirectUrl.toString() };
  }
}
