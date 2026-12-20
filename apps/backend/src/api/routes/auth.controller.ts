import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpException,
  Logger,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { Response, Request } from 'express';

import { CreateOrgUserDto } from '@postmill-ai/nestjs-libraries/dtos/auth/create.org.user.dto';
import { LoginUserDto } from '@postmill-ai/nestjs-libraries/dtos/auth/login.user.dto';
import {
  AuthService,
  type OAuthExchangeOptions,
} from '@postmill-ai/backend/services/auth/auth.service';
import { ForgotReturnPasswordDto } from '@postmill-ai/nestjs-libraries/dtos/auth/forgot-return.password.dto';
import { ActivateUserDto } from '@postmill-ai/nestjs-libraries/dtos/auth/activate.user.dto';
import { ForgotPasswordDto } from '@postmill-ai/nestjs-libraries/dtos/auth/forgot.password.dto';
import { ResendActivationDto } from '@postmill-ai/nestjs-libraries/dtos/auth/resend-activation.dto';
import { VerifyEmailDto } from '@postmill-ai/nestjs-libraries/dtos/auth/verify-email.dto';
import { RefreshTokenDto } from '@postmill-ai/nestjs-libraries/dtos/auth/refresh-token.dto';
import { OAuthLinkQueryDto } from '@postmill-ai/nestjs-libraries/dtos/auth/oauth-link-query.dto';
import { OAuthExchangeDto } from '@postmill-ai/nestjs-libraries/dtos/auth/oauth-exchange.dto';
import { NativeOAuthExchangeDto } from '@postmill-ai/nestjs-libraries/dtos/auth/native-oauth-exchange.dto';
import { ApiQuery, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { getCookieUrlFromDomain } from '@postmill-ai/helpers/subdomain/subdomain.management';
import {
  OAUTH_STATE_COOKIE,
  OAUTH_STATE_TTL_SECONDS,
  oauthStateFromAuthorizeUrl,
  oauthStateMatchesCookie,
  requiresBrowserBoundOAuthState,
} from '@postmill-ai/helpers/auth/oauth.state';
import { isNotSecuredDev } from '@postmill-ai/helpers/utils/not.secured';
import { EmailService } from '@postmill-ai/nestjs-libraries/services/email.service';
import { RealIP } from 'nestjs-real-ip';
import { UserAgent } from '@postmill-ai/nestjs-libraries/user/user.agent';
import { Provider } from '@prisma/client';
import * as Sentry from '@sentry/nestjs';
import { issueCsrfToken } from '@postmill-ai/backend/services/auth/csrf.middleware';
import { assertTrustedAuthOrigin } from '@postmill-ai/backend/services/auth/auth.origin';
import { AuthProviderManager } from '@postmill-ai/backend/services/auth/providers/auth-provider.manager';

const clearInviteCookie = (response: Response) =>
  response.clearCookie('org', {
    domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
    path: '/',
  });

const parseOrigin = (value?: string | string[]) => {
  if (typeof value !== 'string') {
    return null;
  }

  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
};

const assertInviteOrigin = (req: Request) => {
  if (!req.cookies?.org) {
    return;
  }

  const sourceOrigin = parseOrigin(
    req.headers.origin ?? req.headers.referer
  );
  const trusted = [process.env.FRONTEND_URL, process.env.MAIN_URL].some(
    (origin) => parseOrigin(origin) === sourceOrigin
  );

  if (!sourceOrigin || !trusted) {
    throw new ForbiddenException(
      'Invite authentication requires a same-origin request'
    );
  }
};

const clearOAuthStateCookie = (response: Response) =>
  response.clearCookie(OAUTH_STATE_COOKIE, {
    domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
    path: '/',
  });

// Existing native/mobile clients post the callback straight from their HTTP
// client: no browser fetch metadata and no browser state cookie. Browsers
// always attach Origin/Referer/Sec-Fetch-Site to this JSON POST, so they keep
// taking the cookie-bound path. The legacy native bridge still relies on the
// adapter's server-side one-time state claim, and a state started with PKCE
// can never downgrade to it.
const isCookielessNativeRequest = (req: Request): boolean => {
  const headers = req.headers ?? {};
  return (
    !req.cookies?.[OAUTH_STATE_COOKIE] &&
    headers.origin === undefined &&
    headers.referer === undefined &&
    headers['sec-fetch-site'] === undefined
  );
};


@ApiTags('Auth')
@Controller('/auth')
export class AuthController {
  private readonly _logger = new Logger(AuthController.name);
  constructor(
    private _authService: AuthService,
    private _emailService: EmailService,
    private _authProviderManager: AuthProviderManager
  ) {}

  @Get('/providers')
  async getProviders() {
    return this._authProviderManager.getProviders();
  }

  @Get('/can-register')
  async canRegister() {
    return {
      register: await this._authService.canRegister(Provider.LOCAL as string),
    };
  }

  @Post('/register')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  async register(
    @Req() req: Request,
    @Body() body: CreateOrgUserDto,
    @Res({ passthrough: false }) response: Response,
    @RealIP() ip: string,
    @UserAgent() userAgent: string
  ) {
    assertInviteOrigin(req);
    assertTrustedAuthOrigin(req);
    try {
      const getOrgFromCookie = this._authService.getOrgFromCookie(
        req?.cookies?.org
      );
      if (req?.cookies?.org && !getOrgFromCookie) {
        clearInviteCookie(response);
        response.status(400).json({ message: 'Invitation is invalid or expired' });
        return;
      }

      const { jwt, refreshToken, addedOrg } =
        await this._authService.routeAuth(
          body.provider,
          body,
          ip,
          userAgent,
          getOrgFromCookie,
          getOrgFromCookie ? req.cookies.org : undefined
        );

      const activationRequired =
        body.provider === 'LOCAL' && this._emailService.hasProvider();

      if (activationRequired) {
        response.header('activate', 'true');
        response.status(200).json({ activate: true });
        return;
      }

      response.cookie('auth', jwt, {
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

      response.cookie('refresh_token', refreshToken, {
        domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
        ...(!isNotSecuredDev(process.env)
          ? {
              secure: true,
              httpOnly: true,
              sameSite: 'none',
            }
          : {}),
        expires: new Date(Date.now() + 1000 * 60 * 60 * 24 * 30),
      });

      issueCsrfToken(response);

      if (typeof addedOrg !== 'boolean' && addedOrg?.organizationId) {
        response.cookie('showorg', addedOrg.organizationId, {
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

      Sentry.metrics.count('new_user', 1);
      response.header('onboarding', 'true');
      response.status(200).json({
        register: true,
      });
    } catch (e: any) {
      Logger.error('Registration failed', e instanceof Error ? e.message : String(e), AuthController.name);
      response.status(400).json({
        message: e instanceof BadRequestException ? e.message : 'Registration failed',
      });
    }
  }

  @Post('/login')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  async login(
    @Req() req: Request,
    @Body() body: LoginUserDto,
    @Res({ passthrough: false }) response: Response,
    @RealIP() ip: string,
    @UserAgent() userAgent: string
  ) {
    assertInviteOrigin(req);
    assertTrustedAuthOrigin(req);
    try {
      const getOrgFromCookie = this._authService.getOrgFromCookie(
        req?.cookies?.org
      );
      const invite = req?.cookies?.org && !getOrgFromCookie ? false : getOrgFromCookie;
      if (req?.cookies?.org && !getOrgFromCookie) {
        clearInviteCookie(response);
      }

      const { jwt, refreshToken, addedOrg, inviteError } =
        await this._authService.routeAuth(
          body.provider,
          body,
          ip,
          userAgent,
          invite
        );

      response.cookie('auth', jwt, {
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

      response.cookie('refresh_token', refreshToken, {
        domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
        ...(!isNotSecuredDev(process.env)
          ? {
              secure: true,
              httpOnly: true,
              sameSite: 'none',
            }
          : {}),
        expires: new Date(Date.now() + 1000 * 60 * 60 * 24 * 30),
      });

      if (typeof addedOrg !== 'boolean' && addedOrg?.organizationId) {
        response.cookie('showorg', addedOrg.organizationId, {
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

      issueCsrfToken(response);
      // A skipped invite join still signs the user in, but the response must
      // reach the login page instead of triggering its generic reload so the
      // page can explain why they didn't join.
      if (inviteError) {
        clearInviteCookie(response);
      } else {
        response.header('reload', 'true');
      }
      response.status(200).json({
        login: true,
        ...(inviteError ? { inviteError } : {}),
      });
    } catch (e: any) {
      Logger.error('Login failed', e instanceof Error ? e.message : String(e), AuthController.name);
      response.status(400).send(
        e?.message === 'User is not activated'
          ? 'User is not activated'
          : 'Invalid credentials'
      );
    }
  }

  @Post('/forgot')
  @Throttle({ default: { limit: 3, ttl: 60000 } })
  async forgot(@Body() body: ForgotPasswordDto) {
    try {
      await this._authService.forgot(body.email);
      return {
        forgot: true,
      };
    } catch (e) {
      return {
        forgot: false,
      };
    }
  }

  @Post('/forgot-return')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  async forgotReturn(@Body() body: ForgotReturnPasswordDto) {
    const reset = await this._authService.forgotReturn(body);
    return {
      reset: !!reset,
    };
  }

  @Get('/oauth-mobile-callback')
  @ApiQuery({ name: 'state', type: String, required: false })
  mobileCallback(
    @Query('code') code: string,
    @Query('state') state: string | string[] | undefined,
    @Res({ passthrough: false }) response: Response
  ) {
    const singleState = typeof state === 'string' ? state : undefined;
    if (state !== undefined && singleState === undefined) {
      throw new BadRequestException('Invalid state');
    }
    const scheme = process.env.MOBILE_APP_SCHEME || 'postmill://auth/callback';
    const params = new URLSearchParams();
    if (code) params.set('code', code);
    if (singleState) params.set('state', singleState);
    return response.redirect(302, `${scheme}?${params.toString()}`);
  }

  @Get('/oauth/:provider')
  async oauthLink(
    @Param('provider') provider: string,
    @Query() query: OAuthLinkQueryDto,
    @Res({ passthrough: true }) response: Response
  ) {
    const link = await this._authService.oauthLink(provider, query);
    const browserBound = requiresBrowserBoundOAuthState(provider);
    const state = browserBound ? oauthStateFromAuthorizeUrl(link) : null;

    // A native client may bind its cookieless exchange with PKCE. The
    // challenge lives under the server-minted state so the versioned native
    // exchange can verify the client's verifier without a browser cookie.
    if (
      query.code_challenge !== undefined ||
      query.code_challenge_method !== undefined
    ) {
      if (!browserBound) {
        throw new BadRequestException(
          'Native OAuth PKCE is only supported for OAuth login providers'
        );
      }
      if (query.code_challenge_method !== 'S256' || !query.code_challenge) {
        throw new BadRequestException(
          'Invalid code challenge method — S256 is required'
        );
      }
      if (!state) {
        throw new BadRequestException(
          'Sign-in could not be started. Please try again.'
        );
      }
      await this._authService.storeNativeOAuthPkce(
        provider,
        state,
        query.code_challenge
      );
    }

    // Bind this attempt to the browser that asked for the link. The callback
    // must present this HttpOnly cookie alongside the same OAuth state; a
    // missing/mismatched cookie fails closed in AuthService.checkExists.
    if (browserBound) {
      if (!state) {
        throw new BadRequestException(
          'Sign-in could not be started. Please try again.'
        );
      }
      response.cookie(OAUTH_STATE_COOKIE, state, {
        domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
        path: '/',
        httpOnly: true,
        sameSite: 'lax',
        maxAge: OAUTH_STATE_TTL_SECONDS * 1000,
        ...(isNotSecuredDev(process.env) ? {} : { secure: true }),
      });
    }

    return link;
  }

  @Post('/activate')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  async activate(
    @Req() req: Request,
    @Body() body: ActivateUserDto,
    @Res({ passthrough: false }) response: Response,
    @RealIP() ip: string,
    @UserAgent() userAgent: string
  ) {
    assertTrustedAuthOrigin(req);
    const activate = await this._authService.activate(
      body.code,
      body.password,
      body.datafast_visitor_id,
      ip,
      userAgent
    );
    if (!activate) {
      return response.status(200).json({
        can: false,
        reason: activate === null ? 'invalid' : 'already_activated',
      });
    }

    response.cookie('auth', activate, {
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

    issueCsrfToken(response);
    response.header('onboarding', 'true');

    return response.status(200).json({ can: true });
  }

  @Post('/verify-email')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  async verifyEmail(@Req() req: Request, @Body() body: VerifyEmailDto) {
    assertTrustedAuthOrigin(req);
    return { verified: await this._authService.verifyEmail(body.code) };
  }

  @Post('/resend-activation')
  @Throttle({ default: { limit: 3, ttl: 60000 } })
  async resendActivation(@Body() body: ResendActivationDto) {
    // Fail closed before any account lookup: with no complete delivery path the
    // enqueue would be a no-op, so reporting success would be a lie. This reads
    // only deployment configuration, never the address, so it cannot be used to
    // probe which emails have pending accounts.
    if (!this._emailService.hasProvider()) {
      return {
        success: false,
        message: 'Resend activation failed',
      };
    }

    try {
      await this._authService.resendActivationEmail(body.email);
    } catch (e: any) {
      this._logger.error(
        `Resend activation failed: ${(e as Error)?.message ?? String(e)}`
      );
    }

    // Anonymous callers must not be able to tell unknown, pending and
    // already-activated addresses apart, so this response never varies.
    return {
      success: true,
    };
  }

  @Post('/oauth/:provider/exists')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  async oauthExists(
    @Req() req: Request,
    @Body() body: OAuthExchangeDto,
    @Param('provider') provider: string,
    @Res({ passthrough: false }) response: Response,
    @RealIP() ip: string,
    @UserAgent() userAgent: string
  ) {
    return this.handleOAuthExists(
      req,
      body?.code,
      body?.redirect_uri,
      body?.state,
      provider,
      response,
      ip,
      userAgent
    );
  }

  @Post('/native/v1/oauth/:provider/exists')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  async oauthNativeExists(
    @Req() req: Request,
    @Body() body: NativeOAuthExchangeDto,
    @Param('provider') provider: string,
    @Res({ passthrough: false }) response: Response,
    @RealIP() ip: string,
    @UserAgent() userAgent: string
  ) {
    const codeVerifier = body?.code_verifier;
    const callbackCodeVerifier =
      typeof codeVerifier === 'string' ? codeVerifier : undefined;
    if (codeVerifier !== undefined && callbackCodeVerifier === undefined) {
      throw new BadRequestException('Invalid code_verifier');
    }
    return this.handleOAuthExists(
      req,
      body?.code,
      body?.redirect_uri,
      body?.state,
      provider,
      response,
      ip,
      userAgent,
      {
        nativeEndpoint: true,
        ...(callbackCodeVerifier !== undefined
          ? { codeVerifier: callbackCodeVerifier }
          : {}),
      }
    );
  }

  private async handleOAuthExists(
    req: Request,
    code: string,
    redirect_uri: string | undefined,
    state: string | string[] | undefined,
    provider: string,
    response: Response,
    ip: string,
    userAgent: string,
    options: { nativeEndpoint?: boolean; codeVerifier?: string } = {}
  ) {
    const callbackState = typeof state === 'string' ? state : undefined;
    if (state !== undefined && callbackState === undefined) {
      throw new BadRequestException('Invalid state');
    }
    assertInviteOrigin(req);
    assertTrustedAuthOrigin(req);
    // Read the browser binding before clearing it. Only the attempt this
    // callback belongs to may consume the cookie: clearing a different
    // attempt's cookie would cancel a second sign-in started in another tab,
    // or one the victim started before opening a foreign callback link.
    const stateCookie = req.cookies?.[OAUTH_STATE_COOKIE];
    if (oauthStateMatchesCookie(callbackState, stateCookie)) {
      clearOAuthStateCookie(response);
    }

    // Invite links park the signed org payload in an httpOnly cookie. Read it
    // here like register/login do; an existing OAuth account never reaches the
    // register form, so this is its only chance to join the inviting org.
    const getOrgFromCookie = this._authService.getOrgFromCookie(
      req?.cookies?.org
    );
    const invite =
      req?.cookies?.org && !getOrgFromCookie ? false : getOrgFromCookie;
    if (req?.cookies?.org && !getOrgFromCookie) {
      clearInviteCookie(response);
    }

    let exchangeOptions: OAuthExchangeOptions | undefined;
    if (options.nativeEndpoint) {
      exchangeOptions = {
        native: true,
        ...(options.codeVerifier !== undefined
          ? { codeVerifier: options.codeVerifier }
          : {}),
        ...(options.codeVerifier === undefined && isCookielessNativeRequest(req)
          ? { legacyNative: true }
          : {}),
      };
    } else if (isCookielessNativeRequest(req)) {
      // Existing native/mobile clients use the unversioned endpoint without a
      // browser cookie. Keep them working through the provider's one-time
      // Redis state claim while clients migrate to the PKCE-bound native
      // exchange above.
      exchangeOptions = { legacyNative: true };
    }

    const { jwt, token, refreshToken, userId, emailRequired, addedOrg, inviteError } =
      exchangeOptions
        ? await this._authService.checkExists(
            provider,
            code,
            redirect_uri,
            callbackState,
            stateCookie,
            invite,
            ip,
            userAgent,
            exchangeOptions
          )
        : await this._authService.checkExists(
            provider,
            code,
            redirect_uri,
            callbackState,
            stateCookie,
            invite,
            ip,
            userAgent
          );

    if (token) {
      // emailRequired is set when the provider returned no email (e.g. Apple
      // with a hidden relay address); undefined keys drop out of the JSON.
      return response.json({ token, emailRequired });
    }

    response.cookie('auth', jwt, {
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

    if (userId && refreshToken) {
      response.cookie('refresh_token', refreshToken, {
        domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
        ...(!isNotSecuredDev(process.env)
          ? {
              secure: true,
              httpOnly: true,
              sameSite: 'none',
            }
          : {}),
        expires: new Date(Date.now() + 1000 * 60 * 60 * 24 * 30),
      });
    }

    // A valid invite was consumed for an existing account: land the user in
    // the inviting org and drop the now-spent cookie. New accounts keep the
    // cookie so the follow-up register request can join them.
    if (invite && userId) {
      clearInviteCookie(response);
      if (typeof addedOrg !== 'boolean' && addedOrg?.organizationId) {
        response.cookie('showorg', addedOrg.organizationId, {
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
    }

    issueCsrfToken(response);

    // A skipped invite join still signs the user in, but the reason must reach
    // the callback page (and the popup opener) instead of a bare `reload`.
    if (inviteError) {
      return response.status(200).json({
        login: true,
        inviteError,
      });
    }

    response.header('reload', 'true');

    response.status(200).json({
      login: true,
    });
  }

  @Post('/refresh')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  async refresh(
    @Req() req: Request,
    @Body() body: RefreshTokenDto,
    @Res({ passthrough: false }) response: Response,
    @RealIP() ip: string,
    @UserAgent() userAgent: string
  ) {
    try {
      const refreshToken = body?.refreshToken || req.cookies?.refresh_token;
      if (!refreshToken) {
        throw new HttpException('Refresh token is missing', 400);
      }

      const { jwt, refreshToken: newRefreshToken } =
        await this._authService.refreshAccessToken(refreshToken, ip, userAgent);

      response.cookie('auth', jwt, {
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

      response.cookie('refresh_token', newRefreshToken, {
        domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
        ...(!isNotSecuredDev(process.env)
          ? {
              secure: true,
              httpOnly: true,
              sameSite: 'none',
            }
          : {}),
        expires: new Date(Date.now() + 1000 * 60 * 60 * 24 * 30),
      });

      issueCsrfToken(response);
      response.status(200).json({ login: true });
    } catch (e: unknown) {
      Logger.error('Refresh failed', e instanceof Error ? e.message : String(e), AuthController.name);
      response.status(401).json({ error: 'Invalid or expired refresh token' });
    }
  }
}
