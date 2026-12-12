import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Provider, User, UserOrganization } from '@prisma/client';
import { CreateOrgUserDto } from '@postmill-ai/nestjs-libraries/dtos/auth/create.org.user.dto';
import { LoginUserDto } from '@postmill-ai/nestjs-libraries/dtos/auth/login.user.dto';
import { UsersService } from '@postmill-ai/nestjs-libraries/database/prisma/users/users.service';
import { OrganizationService } from '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.service';
import { AuthService as AuthChecker } from '@postmill-ai/helpers/auth/auth.service';
import { ProvidersManager } from '@postmill-ai/backend/services/auth/providers/providers.manager';
import { AuthProviderAbstract } from '@postmill-ai/backend/services/auth/providers.interface';
import dayjs from 'dayjs';
import { NotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service';
import { ForgotReturnPasswordDto } from '@postmill-ai/nestjs-libraries/dtos/auth/forgot-return.password.dto';
import { OAuthLinkQueryDto } from '@postmill-ai/nestjs-libraries/dtos/auth/oauth-link-query.dto';
import { NewsletterService } from '@postmill-ai/nestjs-libraries/newsletter/newsletter.service';
import { safeFetch } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';
import crypto from 'crypto';

// A provider's identity must be a real, non-blank string. Adapters that
// stringify a missing subject (`String(userData.id)`) or receive a numeric
// subject used to yield the literal ids 'undefined'/'null' or a non-string,
// which matched one shared account or threw a TypeError (KAN-1511).
function isUsableProviderId(id: unknown): id is string {
  if (typeof id !== 'string') {
    return false;
  }
  const trimmed = id.trim();
  return trimmed !== '' && trimmed !== 'undefined' && trimmed !== 'null';
}

@Injectable()
export class AuthService {
  constructor(
    private _userService: UsersService,
    private _organizationService: OrganizationService,
    private _notificationService: NotificationService,
    private _providerManager: ProvidersManager
  ) {}

  private generateRefreshToken(): string {
    return crypto.randomBytes(64).toString('hex');
  }

  private hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  async createSession(userId: string, ip: string, userAgent: string) {
    const refreshToken = this.generateRefreshToken();
    const tokenHash = this.hashToken(refreshToken);

    await this._userService.createSession({
      userId,
      tokenHash,
      expiresAt: dayjs().add(30, 'day').toDate(),
      ip,
      userAgent,
    });

    return refreshToken;
  }

  private async handleProviderPicture(
    userId: string,
    email: string,
    pictureUrl?: string | null
  ) {
    let avatarUrl: string | null = null;

    if (pictureUrl) {
      avatarUrl = pictureUrl;
    } else if (email) {
      const md5 = crypto.createHash('md5').update(email.toLowerCase().trim()).digest('hex');
      avatarUrl = `https://www.gravatar.com/avatar/${md5}?d=404&s=200`;
    }

    if (avatarUrl) {
      await this._userService.updateUserAvatar(userId, avatarUrl);
    }
  }

  async canRegister(provider: string) {
    if (
      process.env.DISABLE_REGISTRATION !== 'true' ||
      provider === Provider.GENERIC
    ) {
      return true;
    }

    return (await this._organizationService.getCount()) === 0;
  }

  // Sent once per account, after the account is real: LOCAL on first
  // activation, OAuth on registration. Mail failures must never break auth.
  private async _sendWelcomeEmail(email: string) {
    try {
      await this._notificationService.sendEmail(
        email,
        'Welcome to Postmill',
        `<p>Welcome aboard — your account is ready.</p>
         <p>New here? The <a href="https://docs.postmill.ai/user-guide/">User Guide</a> walks you through connecting channels, scheduling your first posts, and using the AI agent.</p>
         <p>Found a bug? <a href="https://github.com/postmill-ai/postmill-app/issues">Open an issue on GitHub</a>.</p>
         <p>Questions? Contact <a href="mailto:support@postmill.ai">support@postmill.ai</a> or just reply to this email.</p>`,
        'support@postmill.ai'
      );
    } catch (err) {
      Logger.warn(
        `Welcome email failed: ${(err as Error)?.message ?? String(err)}`
      );
    }
  }

  // Operator alert, one per NEW TENANT: this only runs in the register paths
  // (which always createOrgAndUser), never in the invite flow (addUserToOrg),
  // so users joining an existing org don't trigger it. Unset env = disabled.
  private async _notifyAdminSignup(opts: {
    email: string;
    provider: string;
    company?: string;
    context: 'registered' | 'activated';
  }) {
    const to = process.env.ADMIN_NOTIFICATIONS_EMAIL;
    if (!to) return;
    try {
      await this._notificationService.sendEmail(
        to,
        `New Postmill signup: ${opts.email}`,
        `<ul>
           <li><strong>Email:</strong> ${opts.email}</li>
           <li><strong>Provider:</strong> ${opts.provider}</li>
           ${opts.company ? `<li><strong>Org:</strong> ${opts.company}</li>` : ''}
           <li><strong>Status:</strong> ${opts.context}</li>
           <li><strong>Time:</strong> ${new Date().toISOString()}</li>
         </ul>`
      );
    } catch (err) {
      Logger.warn(
        `Admin signup alert failed: ${(err as Error)?.message ?? String(err)}`
      );
    }
  }

  async routeAuth(
    provider: Provider,
    body: CreateOrgUserDto | LoginUserDto,
    ip: string,
    userAgent: string,
    addToOrg?: boolean | { orgId: string; role: 'USER' | 'ADMIN'; id: string; roleId?: string }
  ) {
    let user: User;
    let addedOrg: UserOrganization | false = false;

    if (provider === Provider.LOCAL) {
      if (process.env.DISALLOW_PLUS && body.email.includes('+')) {
        throw new Error('Email with plus sign is not allowed');
      }
      if (body instanceof CreateOrgUserDto) {
        body.email = body.email.toLowerCase();
      }
      const existingUser = await this._userService.getUserByEmail(body.email);
      if (body instanceof CreateOrgUserDto) {
        if (existingUser) {
          throw new Error('Email already exists');
        }

        if (!(await this.canRegister(provider))) {
          throw new Error('Registration is disabled');
        }

        if (addToOrg && typeof addToOrg !== 'boolean') {
          const created = await this._organizationService.createInvitedUser(
            body,
            ip,
            userAgent,
            addToOrg,
          );
          user = created.user;
          addedOrg = created.membership;
        } else {
          const create = await this._organizationService.createOrgAndUser(
            body,
            ip,
            userAgent
          );
          user = create.users[0].user;
        }

        // Set Gravatar avatar for local email signups.
        await this.handleProviderPicture(user.id, user.email, null);

        const jwt = await this.jwt(user);
        const refreshToken = await this.createSession(user.id, ip, userAgent);

        await this._notificationService.sendEmail(
          body.email,
          'Activate your account',
          `Click <a href="${process.env.FRONTEND_URL}/auth/activate/${jwt}">here</a> to activate your account`
        );
        return { addedOrg, jwt, refreshToken };
      }

      if (!existingUser || !AuthChecker.comparePassword(body.password, existingUser.password)) {
        throw new Error('Invalid user name or password');
      }

      if (!existingUser.activated) {
        throw new Error('User is not activated');
      }

      user = existingUser;
    } else {
      const providerResult = await this.loginOrRegisterProvider(
        provider,
        body as CreateOrgUserDto,
        ip,
        userAgent,
        addToOrg,
      );
      user = providerResult.user;
      addedOrg = providerResult.addedOrg;
    }

    if (addToOrg && typeof addToOrg !== 'boolean' && !addedOrg) {
      addedOrg = await this._organizationService.addUserToOrg(
        user.id,
        addToOrg.id,
        addToOrg.orgId,
        addToOrg.role,
        addToOrg.roleId,
      );
    }

    if (addToOrg && typeof addToOrg !== 'boolean' && !addedOrg) {
      Logger.warn(
        `Invite join skipped at login: user=${user.id} org=${addToOrg.orgId}`,
        AuthService.name
      );
    }

    const jwt = await this.jwt(user);
    const refreshToken = await this.createSession(user.id, ip, userAgent);

    return { addedOrg, jwt, refreshToken };
  }

  public getOrgFromCookie(cookie?: string) {
    if (!cookie) {
      return false;
    }

    try {
      const getOrg: any = AuthChecker.verifyJWT(cookie);
      if (dayjs(getOrg.timeLimit).isBefore(dayjs())) {
        return false;
      }

      return getOrg as {
        email: string;
        role: 'USER' | 'ADMIN';
        roleId?: string;
        orgId: string;
        id: string;
      };
    } catch (err) {
      return false;
    }
  }

  /**
   * Atomically consume a single-use provider credential (Wallet challenge)
   * right before this exchange issues a session. Optional on the adapter: OAuth
   * access tokens are reusable, so most providers omit it.
   * A failed consumption means the payload was already redeemed — never mint a
   * session for a replay.
   */
  private async _consumeProviderToken(
    providerInstance: AuthProviderAbstract,
    providerToken: string
  ) {
    try {
      await providerInstance.consumeToken?.(providerToken);
    } catch (error) {
      Logger.warn(
        `Provider credential consumption failed: ${
          (error as Error)?.message ?? String(error)
        }`,
        AuthService.name
      );
      throw new BadRequestException(
        'Sign-in could not be completed. Please restart the sign-in and try again.'
      );
    }
  }

  private async loginOrRegisterProvider(
    provider: Provider,
    body: CreateOrgUserDto,
    ip: string,
    userAgent: string,
    addToOrg?: boolean | { orgId: string; role: 'USER' | 'ADMIN'; id: string; roleId?: string }
  ): Promise<{ user: User; addedOrg: UserOrganization | false }> {
    await this.assertProviderConfigured(provider);
    const providerInstance = this._providerManager.getProvider(provider);
    const providerUser = await providerInstance.getUser(body.providerToken);

    // Central backstop: an adapter that cannot verify the caller must never
    // yield an identity. An empty id used to resolve to one shared provider
    // account, so anyone repeating the request was logged into it (KAN-1332).
    // The same holds for a stringified missing subject (KAN-1511).
    if (!providerUser || !isUsableProviderId(providerUser.id)) {
      throw new BadRequestException('Invalid provider token');
    }

    // The signed payload is the credential, so burn it before touching the
    // account: a replay must fail even if the first exchange stopped at the
    // register screen. (checkExists leaves the token intact for this hop.)
    await this._consumeProviderToken(providerInstance, body.providerToken);

    const user = await this._userService.getUserByProvider(
      providerUser.id,
      provider
    );
    if (user) {
      return { user, addedOrg: false as const };
    }

    if (!(await this.canRegister(provider))) {
      throw new Error('Registration is disabled');
    }

    // Providers can return no email (Apple with a hidden relay address — the
    // register form re-prompted for one via the emailRequired flag). Refuse to
    // mint an account without any address.
    const email = providerUser.email || body.email;
    if (!email) {
      throw new BadRequestException(
        'An email address is required to complete registration'
      );
    }

    const registration = {
      company: body.company,
      email,
      password: '',
      provider,
      providerId: providerUser.id,
      datafast_visitor_id: body.datafast_visitor_id,
      name: providerUser.name || body.name || undefined,
      lastName: body.lastName || undefined,
      preferredLanguage: body.preferredLanguage,
    };
    const invited = addToOrg && typeof addToOrg !== 'boolean' ? addToOrg : undefined;
    let newUser: User;
    let addedOrg: UserOrganization | false = false;
    let registrationOrgId: string;

    if (invited) {
      const created = await this._organizationService.createInvitedUser(
        registration,
        ip,
        userAgent,
        invited,
      );
      newUser = created.user;
      addedOrg = created.membership;
      registrationOrgId = invited.orgId;
    } else {
      const created = await this._organizationService.createOrgAndUser(
        registration,
        ip,
        userAgent
      );
      newUser = created.users[0].user;
      registrationOrgId = created.id;
    }

    this._track('register', email, body.datafast_visitor_id).catch(
      (err) => {}
    );

    // Synthetic addresses (e.g. x_<id>@x.login.postmill.local) are minted by
    // providers that return no email — never enroll them in the newsletter or
    // send them any email.
    if (!email.endsWith('.login.postmill.local')) {
      await NewsletterService.register(email);
      await this._sendWelcomeEmail(email);
    }
    if (!invited) {
      await this._notifyAdminSignup({
        email,
        provider: String(provider),
        company: body.company,
        context: 'registered',
      });
    }

    try {
      if (providerInstance?.postRegistration) {
        await providerInstance.postRegistration(body.providerToken, registrationOrgId);
      }
    } catch (err) {
      // Don't fail registration if postRegistration fails
    }

    const pictureUrl = providerUser.picture ?? null;
    await this.handleProviderPicture(newUser.id, newUser.email, pictureUrl);

    return { user: newUser, addedOrg };
  }

  private async _track(
    name: string,
    email: string,
    datafast_visitor_id: string
  ) {
    if (email && datafast_visitor_id && process.env.DATAFAST_API_KEY) {
      try {
        // Fixed public host, but routed through safeFetch to align with the outbound-HTTP
        // standard (SSRF dispatcher + per-hop redirect re-validation).
        await safeFetch('https://datafa.st/api/v1/goals', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${process.env.DATAFAST_API_KEY}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            datafast_visitor_id: datafast_visitor_id,
            name: name,
            metadata: {
              email,
            },
          }),
        });
      } catch (err) {}
    }
  }

  async forgot(email: string) {
    const user = await this._userService.getUserByEmail(email);
    if (!user || user.providerName !== Provider.LOCAL) {
      return false;
    }

    const resetValues = AuthChecker.signJWT({
      id: user.id,
      expires: dayjs().add(20, 'minutes').format('YYYY-MM-DD HH:mm:ss'),
    });

    await this._notificationService.sendEmail(
      user.email,
      'Reset your password',
      `You have requested to reset your password. <br />Click <a href="${process.env.FRONTEND_URL}/auth/forgot/${resetValues}">here</a> to reset your password<br />The link will expire in 20 minutes`
    );
  }

  forgotReturn(body: ForgotReturnPasswordDto) {
    const user = AuthChecker.verifyJWT(body.token) as {
      id: string;
      expires: string;
    };
    if (dayjs(user.expires).isBefore(dayjs())) {
      return false;
    }

    return this._userService.updatePassword(user.id, body.password);
  }

  async activate(code: string, tracking: string) {
    // A malformed/garbage code is a client error (truncated link, bot probe),
    // not a 500 — verifyJWT throws JsonWebTokenError, which would otherwise
    // surface as an unhandled 500 + Sentry event.
    let user: { id: string; activated: boolean; email: string };
    try {
      user = AuthChecker.verifyJWT(code) as typeof user;
    } catch {
      return false;
    }
    if (user.id && !user.activated) {
      const getUserAgain = await this._userService.getUserByEmail(user.email);
      if (getUserAgain.activated) {
        return false;
      }
      await this._userService.activateUser(user.id);
      user.activated = true;
      this._track('register', user.email, tracking).catch((err) => {});
      await NewsletterService.register(user.email);
      // First activation = the LOCAL tenant is real now — welcome + admin alert
      // fire here (not at register), and exactly once (repeat activations
      // return false above before reaching this).
      await this._sendWelcomeEmail(user.email);
      await this._notifyAdminSignup({
        email: user.email,
        provider: 'LOCAL',
        context: 'activated',
      });
      // Sign from the fresh DB row, NOT the verified token payload: the
      // payload carries exp/iat, and jsonwebtoken's sign({expiresIn}) hard-
      // throws when exp is already present — re-signing the verified payload
      // 500s every activation (found by live probe 2026-09-11).
      return this.jwt({ ...getUserAgain, activated: true });
    }

    return false;
  }

  async resendActivationEmail(email: string) {
    const user = await this._userService.getUserByEmail(email);

    if (!user) {
      throw new Error('User not found');
    }

    if (user.activated) {
      throw new Error('Account is already activated');
    }

    const jwt = await this.jwt(user);

    await this._notificationService.sendEmail(
      user.email,
      'Activate your account',
      `Click <a href="${process.env.FRONTEND_URL}/auth/activate/${jwt}">here</a> to activate your account`
    );

    return true;
  }

  oauthLink(provider: string, query?: OAuthLinkQueryDto) {
    const providerInstance = this._providerManager.getProvider(provider);
    return providerInstance.generateLink(query);
  }

  /**
   * Refuse a provider this deployment cannot authenticate with before any
   * adapter or user lookup. Every auth module is registered in the kernel
   * regardless of its credentials, so kernel resolution alone let an
   * unconfigured provider (e.g. Farcaster with no Neynar key) reach the
   * account lookup (KAN-1332).
   */
  private async assertProviderConfigured(provider: string) {
    if (!(await this._providerManager.isConfigured(provider))) {
      throw new BadRequestException(
        `${provider} sign-in is not configured on this deployment`
      );
    }
  }

  async checkExists(
    provider: string,
    code: string,
    redirectUri?: string,
    state?: string
  ) {
    await this.assertProviderConfigured(provider);
    const providerInstance = this._providerManager.getProvider(provider);
    let token: string;
    try {
      token = await providerInstance.getToken(code, redirectUri, state);
    } catch (error) {
      const providerError = (error as { response?: { data?: { error?: string } } })
        ?.response?.data?.error;
      if (
        providerError === 'invalid_grant' ||
        (error instanceof Error && error.message === 'invalid_grant')
      ) {
        throw new BadRequestException(
          'Sign-in could not be completed. Please restart the sign-in and try again.'
        );
      }
      throw error;
    }
    // An adapter returns '' when it could not verify the caller (Farcaster's
    // unapproved signer, wallet's missing/expired/bad signature), and a
    // one-time credential that was already consumed or has expired (Wallet)
    // yields no token either. Fail with the same recoverable 400, never a 500,
    // and never let getUser('') reach the account lookup.
    if (!token || !token.trim()) {
      throw new BadRequestException(
        'Sign-in could not be completed. Please restart the sign-in and try again.'
      );
    }
    const user = await providerInstance.getUser(token);
    if (!user || !isUsableProviderId(user.id)) {
      throw new BadRequestException('Invalid user');
    }
    const checkExists = await this._userService.getUserByProvider(
      user.id,
      provider as Provider
    );
    if (checkExists) {
      // Single-use credentials are burned here — before the session JWT is
      // minted — so replaying the same callback payload cannot mint a second
      // session while the provider-side TTL is still running. The no-account
      // branch below returns the token for the /auth/register hop, which
      // consumes it when it creates the account.
      await this._consumeProviderToken(providerInstance, token);
      const jwt = await this.jwt(checkExists);
      return { jwt, userId: checkExists.id };
    }

    // Providers whose identity can lack an email (Apple with a hidden relay
    // address) signal the register form to re-prompt for one; the user-supplied
    // email then arrives on the /auth/register body. (Separate return branches —
    // a conditional spread here defeats TS's union-member synthesis and breaks
    // destructuring at the controller.)
    if (!user.email) {
      return {
        token,
        userId: undefined as string | undefined,
        emailRequired: true as const,
      };
    }

    return { token, userId: undefined as string | undefined };
  }

  async refreshAccessToken(refreshToken: string, ip: string, userAgent: string) {
    const tokenHash = this.hashToken(refreshToken);
    const session = await this._userService.findSessionByTokenHash(tokenHash);

    if (!session) {
      // Reuse of a rotated-out token revokes the live session it belonged to.
      const rotatedSession =
        await this._userService.findSessionByPreviousTokenHash(tokenHash);
      if (rotatedSession && !rotatedSession.revokedAt) {
        await this._userService.revokeSession(
          rotatedSession.userId,
          rotatedSession.id
        );
        throw new Error('Refresh token reuse detected — session revoked');
      }
      throw new Error('Invalid refresh token');
    }

    if (session.revokedAt) {
      throw new Error('Refresh token has been revoked');
    }

    if (session.expiresAt < new Date()) {
      await this._userService.revokeSession(session.userId, session.id);
      throw new Error('Refresh token has expired');
    }

    // Rotate: generate new token, update session
    const newRefreshToken = this.generateRefreshToken();
    const newTokenHash = this.hashToken(newRefreshToken);

    await this._userService.rotateSessionToken(
      session.userId,
      session.id,
      newTokenHash,
      session.tokenHash,
      ip,
      userAgent
    );

    // Issue new JWT
    const user = await this._userService.getUserById(session.userId);
    if (!user) {
      throw new Error('User not found');
    }

    return { jwt: await this.jwt(user), refreshToken: newRefreshToken };
  }

  async getUserSessions(userId: string) {
    return this._userService.getUserSessions(userId);
  }

  async revokeSession(userId: string, sessionId: string) {
    const session = await this._userService.getSessionById(sessionId);
    if (!session || session.userId !== userId) {
      throw new Error('Session not found');
    }
    await this._userService.revokeSession(userId, sessionId);
  }

  async revokeAllSessions(userId: string, currentTokenHash?: string) {
    if (currentTokenHash) {
      return this._userService.revokeAllSessionsExcept(userId, currentTokenHash);
    }
    return this._userService.revokeAllUserSessions(userId);
  }

  async getSessionByTokenHash(tokenHash: string) {
    return this._userService.findSessionByTokenHash(tokenHash);
  }

  private async jwt(user: Partial<User> & Pick<User, 'id'>) {
    if (user.password) {
      delete user.password;
    }
    return AuthChecker.signJWT(user);
  }
}
