import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Provider, User, UserOrganization } from '@prisma/client';
import { CreateOrgUserDto } from '@postmill-ai/nestjs-libraries/dtos/auth/create.org.user.dto';
import { LoginUserDto } from '@postmill-ai/nestjs-libraries/dtos/auth/login.user.dto';
import { UsersService } from '@postmill-ai/nestjs-libraries/database/prisma/users/users.service';
import {
  isPlaceholderLoginEmail,
  isProviderVerifiedEmail,
} from '@postmill-ai/nestjs-libraries/database/prisma/users/email-verification';
import {
  InviteJoinFailureReason,
  OrganizationService,
} from '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.service';
import {
  AuthService as AuthChecker,
  AUTH_TOKEN_PURPOSE,
} from '@postmill-ai/helpers/auth/auth.service';
import {
  clearOAuthPkceChallenge,
  getOAuthPkceChallenge,
  isValidOAuthPkceVerifier,
  OAUTH_STATE_MAX_LENGTH,
  oauthStateMatchesCookie,
  OAuthLoginStateError,
  OAuthPkceRedis,
  requiresBrowserBoundOAuthState,
  storeOAuthPkceChallenge,
} from '@postmill-ai/helpers/auth/oauth.state';
import { ProvidersManager } from '@postmill-ai/backend/services/auth/providers/providers.manager';
import { AuthProviderAbstract } from '@postmill-ai/backend/services/auth/providers.interface';
import dayjs from 'dayjs';
import { NotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service';
import { ForgotReturnPasswordDto } from '@postmill-ai/nestjs-libraries/dtos/auth/forgot-return.password.dto';
import { OAuthLinkQueryDto } from '@postmill-ai/nestjs-libraries/dtos/auth/oauth-link-query.dto';
import { NewsletterService } from '@postmill-ai/nestjs-libraries/newsletter/newsletter.service';
import { safeFetch } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';
import { escapeHtml } from '@postmill-ai/nestjs-libraries/utils/escape.html';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import crypto from 'crypto';
import { getValidSession } from '@postmill-ai/nestjs-libraries/auth/session-binding';
import {
  sign as signJwt,
  verify as verifyJwt,
  JwtPayload,
} from 'jsonwebtoken';

// Fixed bcrypt hash at the same cost as `AuthService.hashPassword` (12).
// LOCAL login compares against it when the email is unknown, so the bcrypt
// work — and therefore the response time — does not reveal whether an
// account exists.
export const DUMMY_PASSWORD_HASH =
  '$2b$12$3jIgmb9V3aXTzcwHwoQTG.m19/e7wWo9GrZDJwa59AjZ2u6wWNPxi';

const ACTIVATION_TTL = '7d';

const PASSWORD_RESET_TTL = '20m';

const EMAIL_VERIFICATION_TTL = '24h';

/**
 * How an OAuth code exchange proves the callback belongs to the client that
 * started the login. Browser logins use the HttpOnly state cookie; native
 * clients use either their own PKCE verifier (the versioned native exchange)
 * or, during migration, a cookieless non-browser request whose provider state
 * the adapter still redeems exactly once from Redis.
 */
export interface OAuthExchangeOptions {
  /** Set for POST /auth/native/v1/oauth/:provider/exists. */
  native?: boolean;
  /** PKCE verifier echoed by a native client that stored a code_challenge. */
  codeVerifier?: string;
  /** Migration bridge for existing native clients on the legacy endpoint. */
  legacyNative?: boolean;
}

// The browser only ever holds a short-lived, server-signed ticket between the
// OAuth code exchange (POST /auth/oauth/:provider/exists) and the final
// register/login step. Raw provider access tokens are exchanged server-side and
// never accepted back from the client: an access token issued to *another*
// OAuth app on the same provider must not be usable as a Postmill login.
const PROVIDER_LOGIN_TICKET_ISSUER = 'postmill';
const PROVIDER_LOGIN_TICKET_AUDIENCE = 'postmill:provider-login';
const PROVIDER_LOGIN_TICKET_PURPOSE = 'provider-login';
const PROVIDER_LOGIN_TICKET_TTL_SECONDS = 10 * 60;
// A ticket is single-use: its jti is stored in Redis until it is redeemed (or
// the ticket expires, at which point the key's TTL removes it). Redemption is
// GETDEL, so two concurrent register/login requests cannot both succeed.
const PROVIDER_LOGIN_TICKET_KEY_PREFIX = 'provider-login-ticket:';

export interface ProviderLoginIdentity {
  id: string;
  email?: string;
  emailVerified?: boolean;
  name?: string | null;
  picture?: string | null;
}

export interface ProviderLoginTicket extends ProviderLoginIdentity {
  jti: string;
}

interface ProviderLoginTicketPayload extends JwtPayload {
  purpose?: string;
  provider?: string;
  providerId?: string;
  email?: string;
  emailVerified?: boolean;
  name?: string | null;
  picture?: string | null;
}

function createProviderLoginTicket(
  provider: string,
  user: ProviderLoginIdentity
): { ticket: string; jti: string } {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error('JWT_SECRET is not configured');
  }

  const jti = crypto.randomUUID();

  const ticket = signJwt(
    {
      purpose: PROVIDER_LOGIN_TICKET_PURPOSE,
      provider: provider.toUpperCase(),
      providerId: user.id,
      email: user.email,
      emailVerified: user.emailVerified === true,
      name: user.name ?? null,
      picture: user.picture ?? null,
    },
    secret,
    {
      algorithm: 'HS256',
      expiresIn: PROVIDER_LOGIN_TICKET_TTL_SECONDS,
      issuer: PROVIDER_LOGIN_TICKET_ISSUER,
      audience: PROVIDER_LOGIN_TICKET_AUDIENCE,
      jwtid: jti,
    }
  );

  return { ticket, jti };
}

/**
 * Mint a single-use login ticket and register its jti in Redis. The raw
 * provider credential never leaves the server; the browser carries this ticket
 * back to /auth/register or /auth/login, where `loginOrRegisterProvider`
 * redeems it exactly once.
 */
export async function issueProviderLoginTicket(
  provider: string,
  user: ProviderLoginIdentity
): Promise<string> {
  const { ticket, jti } = createProviderLoginTicket(provider, user);

  await ioRedis.set(
    `${PROVIDER_LOGIN_TICKET_KEY_PREFIX}${jti}`,
    '1',
    'EX',
    PROVIDER_LOGIN_TICKET_TTL_SECONDS
  );

  return ticket;
}

function readProviderLoginTicket(
  provider: Provider,
  token: string
): ProviderLoginTicket | null {
  if (!token || !process.env.JWT_SECRET) {
    return null;
  }

  let payload: ProviderLoginTicketPayload;
  try {
    payload = verifyJwt(token, process.env.JWT_SECRET, {
      algorithms: ['HS256'],
      issuer: PROVIDER_LOGIN_TICKET_ISSUER,
      audience: PROVIDER_LOGIN_TICKET_AUDIENCE,
    }) as ProviderLoginTicketPayload;
  } catch {
    return null;
  }

  if (
    payload.purpose !== PROVIDER_LOGIN_TICKET_PURPOSE ||
    payload.provider !== provider.toUpperCase() ||
    typeof payload.providerId !== 'string' ||
    !payload.providerId ||
    typeof payload.jti !== 'string' ||
    !payload.jti
  ) {
    return null;
  }

  return {
    id: payload.providerId,
    email: typeof payload.email === 'string' ? payload.email : undefined,
    emailVerified: payload.emailVerified === true,
    name: typeof payload.name === 'string' ? payload.name : null,
    picture: typeof payload.picture === 'string' ? payload.picture : null,
    jti: payload.jti,
  };
}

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

  // Reset tokens are bound to the current password hash: changing the password
  // (including using the reset once) changes the hash, so the link dies with
  // it. HMAC keeps the bcrypt hash itself out of the token payload.
  private passwordFingerprint(passwordHash: string): string {
    return crypto
      .createHmac('sha256', process.env.JWT_SECRET || '')
      .update(passwordHash)
      .digest('hex');
  }

  private passwordFingerprintMatches(
    passwordHash: string,
    fingerprint: string
  ): boolean {
    const expected = Buffer.from(this.passwordFingerprint(passwordHash));
    const received = Buffer.from(fingerprint);
    return (
      expected.length === received.length &&
      crypto.timingSafeEqual(expected, received)
    );
  }

  private activationToken(
    user: Pick<User, 'id' | 'email'>,
    sid?: string
  ): string {
    return AuthChecker.signPurposeJWT(
      AUTH_TOKEN_PURPOSE.ACTIVATION,
      { id: user.id, email: user.email, activated: false, ...(sid ? { sid } : {}) },
      ACTIVATION_TTL
    );
  }

  private async newestActiveSessionId(
    userId: string
  ): Promise<string | undefined> {
    return ((await this._userService.getUserSessions(userId)) ?? [])[0]?.id;
  }

  private async createActivationLink(
    user: Pick<User, 'id' | 'email'>
  ): Promise<string> {
    const sessionId = await this.newestActiveSessionId(user.id);
    return `<a href="${process.env.FRONTEND_URL}/auth/activate/${this.activationToken(
      user,
      sessionId
    )}">Activate your account</a>`;
  }

  async createSession(userId: string, ip: string, userAgent: string) {
    const refreshToken = this.generateRefreshToken();
    const tokenHash = this.hashToken(refreshToken);

    const session = await this._userService.createSession({
      userId,
      tokenHash,
      expiresAt: dayjs().add(30, 'day').toDate(),
      ip,
      userAgent,
    });

    return { refreshToken, sessionId: session.id };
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

  // A non-GENERIC sign-up may only bootstrap the very first tenant while
  // registration is disabled. The count here is an early answer; the repository
  // re-checks it under a lock so concurrent attempts cannot both create a tenant.
  private isBootstrapRegistration(provider: string) {
    return (
      process.env.DISABLE_REGISTRATION === 'true' &&
      provider !== Provider.GENERIC
    );
  }

  async canRegister(provider: string) {
    if (!this.isBootstrapRegistration(provider)) {
      return true;
    }

    return (await this._organizationService.getCount()) === 0;
  }

  // Newsletter enrollment is best-effort: the account is already created (or
  // activated), so a vendor outage must not turn the request into a 500 and
  // skip the welcome email/admin alert.
  private async _registerNewsletter(email: string) {
    try {
      await NewsletterService.register(email);
    } catch (err) {
      Logger.warn(
        `Newsletter signup failed: ${(err as Error)?.message ?? String(err)}`
      );
    }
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
           <li><strong>Email:</strong> ${escapeHtml(opts.email)}</li>
           <li><strong>Provider:</strong> ${escapeHtml(opts.provider)}</li>
           ${opts.company ? `<li><strong>Org:</strong> ${escapeHtml(opts.company)}</li>` : ''}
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
    addToOrg?: boolean | { orgId: string; role: 'USER' | 'ADMIN'; id: string; roleId?: string },
    inviteToken?: string
  ) {
    let user: User;
    let addedOrg: UserOrganization | false = false;
    let inviteError: InviteJoinFailureReason | undefined;

    if (provider === Provider.LOCAL) {
      if (process.env.DISALLOW_PLUS && body.email.includes('+')) {
        throw new Error('Email with plus sign is not allowed');
      }
      if (body instanceof CreateOrgUserDto) {
        body.email = body.email.toLowerCase();
      }
      const existingUser = await this._userService.getUserByEmail(body.email);
      if (body instanceof CreateOrgUserDto) {
        // A valid, unused invite is an explicit admission to the inviting org,
        // so it bypasses DISABLE_REGISTRATION. Without one, the gate stands.
        if (
          !(addToOrg && typeof addToOrg !== 'boolean') &&
          !(await this.canRegister(provider))
        ) {
          throw new Error('Registration is disabled');
        }

        if (existingUser) {
          // A self-hosted instance with no email provider signs a new user in
          // immediately, so there is no generic "check your email" answer:
          // keep the explicit error that the ticket allows as an exception.
          if (!this._notificationService.hasEmailProvider()) {
            throw new Error('Email already exists');
          }

          // A consumed or otherwise unusable invite must answer the same for
          // an existing email as it does for a new one. Read-only: this never
          // joins, creates or attaches anything.
          if (addToOrg && typeof addToOrg !== 'boolean') {
            await this._organizationService.assertInviteUsable(addToOrg);
          }

          // Match the new-account bcrypt cost and never await mail enqueue:
          // either would let anonymous callers distinguish account existence.
          AuthChecker.hashPassword(body.password);

          // A pending account cannot sign in until it activates, and older
          // notices carried no activation link — the likeliest reason someone
          // registers twice. Send a fresh activation link (purpose-scoped,
          // short-lived, bound to the newest active session if there is one)
          // so the notice can actually finish the registration. Register never
          // creates a session for someone else's pending account. Activated
          // accounts get no activation link.
          const activationLink =
            existingUser.activated === false
              ? await this.createActivationLink(existingUser)
              : null;

          const signInLink =
            addToOrg && typeof addToOrg !== 'boolean' && inviteToken
              ? `<a href="${process.env.FRONTEND_URL}/?org=${inviteToken}">Sign in to accept the invitation</a>`
              : `<a href="${process.env.FRONTEND_URL}/auth/login">Sign in to your account</a>`;

          void this._notificationService.sendEmail(
            existingUser.email,
            'You already have a Postmill account',
            `<p>A registration was attempted with this email address, but you already have a Postmill account.</p>
             <p>${activationLink ? `${activationLink}. ` : ''}${signInLink}. You can also <a href="${process.env.FRONTEND_URL}/auth/forgot">reset your password</a>. If this wasn't you, you can ignore this email.</p>`
          ).catch((err) => {
            Logger.warn(
              `Existing-account email failed: ${(err as Error)?.message ?? String(err)}`
            );
          });

          return { addedOrg, jwt: '', refreshToken: '', existingAccount: true };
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
            userAgent,
            { enforceBootstrapLimit: this.isBootstrapRegistration(provider) }
          );
          user = create.users[0].user;
        }

        // Set Gravatar avatar for local email signups.
        await this.handleProviderPicture(user.id, user.email, null);

        const { refreshToken, sessionId } = await this.createSession(
          user.id,
          ip,
          userAgent
        );
        const jwt = await this.jwt(user, sessionId);

        // Keep the email round-trip off the response path so its timing does
        // not distinguish a new account from an existing-account notice.
        void this._notificationService.sendEmail(
          body.email,
          'Activate your account',
          `Click <a href="${process.env.FRONTEND_URL}/auth/activate/${this.activationToken(user, sessionId)}">here</a> to activate your account`
        ).catch((err) => {
          Logger.warn(
            `Activation email failed: ${(err as Error)?.message ?? String(err)}`
          );
        });
        return { addedOrg, jwt, refreshToken, existingAccount: false };
      }

      if (!existingUser) {
        // Burn the same bcrypt work as a real account before rejecting, so
        // response timing cannot distinguish an unknown email from a wrong
        // password. Never short-circuit before the compare.
        AuthChecker.comparePassword(body.password, DUMMY_PASSWORD_HASH);
        throw new Error('Invalid user name or password');
      }

      if (!AuthChecker.comparePassword(body.password, existingUser.password)) {
        throw new Error('Invalid user name or password');
      }

      if (!existingUser.activated) {
        // Email delivery can be switched off after a LOCAL account was created
        // pending activation. In that mode there is no activation mail to
        // send, and resend fails closed (#1578), so the account would be
        // permanently unreachable. Match how new signups behave with email
        // off: a correct password activates the account on login.
        if (this._notificationService.hasEmailProvider()) {
          throw new Error('User is not activated');
        }

        await this._userService.activateUser(existingUser.id);
        existingUser.activated = true;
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
      try {
        addedOrg = await this._organizationService.addUserToOrg(
          user.id,
          addToOrg.id,
          addToOrg.orgId,
          addToOrg.role,
          addToOrg.roleId,
        );
      } catch (error) {
        inviteError = 'invitation_join_failed';
        Logger.warn(
          `Invite join failed at login: user=${user.id} org=${addToOrg.orgId} error=${error instanceof Error ? error.name : 'UnknownError'}`,
          AuthService.name
        );
      }

      if (!addedOrg && !inviteError) {
        inviteError =
          (await this._organizationService.getInviteJoinFailureReason(
            addToOrg.id,
            addToOrg.orgId,
          )) ?? undefined;
        Logger.warn(
          `Invite join skipped at login: user=${user.id} org=${addToOrg.orgId} reason=${inviteError ?? 'unknown'}`,
          AuthService.name
        );
      }
    }

    const { refreshToken, sessionId } = await this.createSession(
      user.id,
      ip,
      userAgent
    );
    const jwt = await this.jwt(user, sessionId);

    return { addedOrg, jwt, refreshToken, existingAccount: false, inviteError };
  }

  public getOrgFromCookie(cookie?: string) {
    if (!cookie) {
      return false;
    }

    try {
      const getOrg: any = AuthChecker.verifyJWT(cookie);
      if (
        !getOrg ||
        typeof getOrg !== 'object' ||
        typeof getOrg.orgId !== 'string' ||
        !getOrg.orgId ||
        typeof getOrg.id !== 'string' ||
        !getOrg.id ||
        typeof getOrg.timeLimit !== 'string' ||
        (getOrg.purpose !== undefined && getOrg.purpose !== 'invite')
      ) {
        return false;
      }

      const timeLimit = dayjs(getOrg.timeLimit);
      if (!timeLimit.isValid() || !timeLimit.isAfter(dayjs())) {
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

  // Existing provider accounts created before the explicit flag existed (or
  // before the provider started asserting verification) get it upgraded on a
  // later sign-in, but only when the provider-supplied address is the one
  // already on the account. Never trust a typed address.
  private async _upgradeProviderEmailVerification(
    user: User,
    providerUser: { email?: string; emailVerified?: boolean }
  ): Promise<User> {
    if (
      user.emailVerified !== true &&
      isProviderVerifiedEmail(providerUser.email, providerUser.emailVerified) &&
      providerUser.email?.toLowerCase() === user.email.toLowerCase()
    ) {
      return this._userService.verifyUserEmail(user.id);
    }
    return user;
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
    // body.providerToken is a Postmill-signed ticket minted by checkExists
    // after the server exchanged the authorization code. Never call the
    // adapter with a client-supplied access token: that token may belong to a
    // different OAuth app, and the adapter cannot tell which client it was
    // issued to (X/GitHub/LinkedIn have no audience field to check).
    const providerUser = readProviderLoginTicket(provider, body.providerToken);

    // Central backstop: an adapter that cannot verify the caller must never
    // yield an identity. An empty id used to resolve to one shared provider
    // account, so anyone repeating the request was logged into it (KAN-1332).
    // The same holds for a stringified missing subject (KAN-1511).
    if (!providerUser || !isUsableProviderId(providerUser.id)) {
      throw new BadRequestException('Invalid provider token');
    }

    // Redeem the ticket exactly once, before touching the account: a replay
    // must fail even if the first exchange stopped at the register screen.
    // GETDEL is atomic, so concurrent redemptions cannot both win.
    const redeemed = await ioRedis.getdel(
      `${PROVIDER_LOGIN_TICKET_KEY_PREFIX}${providerUser.jti}`
    );
    if (redeemed !== '1') {
      throw new BadRequestException(
        'Sign-in could not be completed. Please restart the sign-in and try again.'
      );
    }

    const user = await this._userService.getUserByProvider(
      providerUser.id,
      provider
    );
    if (user) {
      // Match LOCAL login: a disabled account must not be signed back in by
      // an otherwise-valid provider token. Fail before jwt()/createSession() so
      // the login boundary never reports success or opens a refresh session for it.
      if (!user.activated) {
        throw new BadRequestException('User is not activated');
      }
      return {
        user: await this._upgradeProviderEmailVerification(user, providerUser),
        addedOrg: false as const,
      };
    }

    const invited = addToOrg && typeof addToOrg !== 'boolean' ? addToOrg : undefined;

    // Same rule as LOCAL registration: an invite admits the user even when
    // self-registration is disabled; all other new provider users are gated.
    if (!invited && !(await this.canRegister(provider))) {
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
      // Only a provider-supplied address can be verified by the provider; when
      // the provider returned none, the address above is user-typed (Apple with
      // a hidden relay) and is unverified until an activation-style proof.
      emailVerified: isProviderVerifiedEmail(
        providerUser.email,
        providerUser.emailVerified
      ),
      datafast_visitor_id: body.datafast_visitor_id,
      name: providerUser.name || body.name || undefined,
      lastName: body.lastName || undefined,
      preferredLanguage: body.preferredLanguage,
    };
    let newUser: User;
    let addedOrg: UserOrganization | false = false;
    let registrationOrgId: string;

    try {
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
          userAgent,
          { enforceBootstrapLimit: this.isBootstrapRegistration(provider) }
        );
        newUser = created.users[0].user;
        registrationOrgId = created.id;
      }
    } catch (error) {
      // Two registrations for the same provider subject can both miss the
      // lookup above. The unique (providerName, providerId) index lets exactly
      // one insert win; converge the loser on that account instead of creating
      // a duplicate user/organization (KAN-1027).
      if ((error as { code?: string })?.code === 'P2002') {
        const existingUser = await this._userService.getUserByProvider(
          providerUser.id,
          provider
        );
        if (existingUser) {
          return { user: existingUser, addedOrg: false as const };
        }
      }
      throw error;
    }

    this._track('register', email, body.datafast_visitor_id).catch(
      (err) => {}
    );

    // Synthetic addresses (e.g. x_<id>@x.login.postmill.local) are minted by
    // providers that return no email — never enroll them in the newsletter or
    // send them any email.
    if (!email.endsWith('.login.postmill.local')) {
      await this._registerNewsletter(email);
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
    if (!user || user.providerName !== Provider.LOCAL || !user.password) {
      return false;
    }

    const resetValues = AuthChecker.signPurposeJWT(
      AUTH_TOKEN_PURPOSE.PASSWORD_RESET,
      { id: user.id, pwd: this.passwordFingerprint(user.password) },
      PASSWORD_RESET_TTL
    );

    // Awaiting the enqueue would make known accounts answer slower than unknown ones.
    this._notificationService.sendEmail(
      user.email,
      'Reset your password',
      `You have requested to reset your password. <br />Click <a href="${process.env.FRONTEND_URL}/auth/forgot/${resetValues}">here</a> to reset your password<br />The link will expire in 20 minutes`
    ).catch((err) => {
      Logger.warn(
        `Password reset email failed: ${(err as Error)?.message ?? String(err)}`
      );
    });
  }

  async forgotReturn(body: ForgotReturnPasswordDto) {
    let payload: { id?: string; purpose?: string; pwd?: string } | null;
    try {
      payload = AuthChecker.verifyJWT(body.token) as typeof payload;
    } catch {
      return false;
    }

    // The JWT signature alone is not enough: only a token minted by forgot()
    // for this purpose, still unexpired (verifyJWT enforces exp), may reset.
    if (
      !payload?.id ||
      payload.purpose !== AUTH_TOKEN_PURPOSE.PASSWORD_RESET ||
      typeof payload.pwd !== 'string' ||
      !payload.pwd
    ) {
      return false;
    }

    const user = await this._userService.getUserById(payload.id);
    if (!user || user.providerName !== Provider.LOCAL || !user.password) {
      return false;
    }

    // Single-use + invalidated by any password change: the fingerprint is
    // derived from the current password hash.
    if (!this.passwordFingerprintMatches(user.password, payload.pwd)) {
      return false;
    }

    return this._userService.resetPasswordWithToken(
      payload.id,
      user.password,
      body.password
    );
  }

  async activate(
    code: string,
    password: string,
    tracking: string,
    ip = '',
    userAgent = ''
  ) {
    // A malformed/garbage code is a client error (truncated link, bot probe),
    // not a 500 — verifyJWT throws JsonWebTokenError, which would otherwise
    // surface as an unhandled 500 + Sentry event.
    let user: {
      id: string;
      activated: boolean;
      email: string;
      sid?: string;
      purpose?: string;
    };
    try {
      user = AuthChecker.verifyJWT(code) as typeof user;
    } catch {
      return null;
    }

    // Links mailed before purpose claims existed remain usable, but reset and
    // session tokens must fail before they can select or activate a user.
    const legacyActivationLink =
      user.purpose === undefined && user.activated === false;
    if (
      user.purpose !== AUTH_TOKEN_PURPOSE.ACTIVATION &&
      !legacyActivationLink
    ) {
      return null;
    }

    // The link proves mailbox ownership; the password is the only credential the
    // person who clicked it chooses. Never activate with whatever was stored at
    // registration — that may have been set by someone pre-registering the
    // address (KAN-864).
    if (!password) {
      return false;
    }

    if (user.id && !user.activated) {
      // The activation token identifies the account by id: the email may have
      // been reused by a newly registered user after this account was deleted.
      // A missing row means the link is stale — treat it like an invalid token
      // instead of dereferencing null (500) or activating a different account.
      const getUserAgain = await this._userService.getUserById(user.id);
      if (!getUserAgain) {
        return null;
      }
      if (getUserAgain.activated) {
        return false;
      }
      const activated = await this._userService.activateUserWithPassword(
        user.id,
        password
      );
      if (!activated) {
        return false;
      }
      this._track('register', user.email, tracking).catch((err) => {});
      await this._registerNewsletter(user.email);
      // First activation = the LOCAL tenant is real now — welcome + admin alert
      // fire here (not at register), and only for the caller that flipped the row.
      await this._sendWelcomeEmail(user.email);
      await this._notifyAdminSignup({
        email: user.email,
        provider: 'LOCAL',
        context: 'activated',
      });
      const session = user.sid
        ? await getValidSession(this._userService, user.id, user.sid)
        : null;
      const sessionId =
        session?.id ??
        (await this.createSession(user.id, ip, userAgent)).sessionId;
      // Sign from the fresh DB row, NOT the verified token payload: the
      // payload carries exp/iat, and jsonwebtoken's sign({expiresIn}) hard-
      // throws when exp is already present — re-signing the verified payload
      // 500s every activation (found by live probe 2026-09-11).
      return this.jwt({ ...getUserAgain, activated: true }, sessionId);
    }

    return false;
  }

  // A pre-upgrade (or provider-unverified) account keeps `emailVerified: false`
  // because there is no stored proof of mailbox ownership. This lets an
  // authenticated account request an explicit proof: a purpose-scoped, signed
  // link mailed to the stored address. Consuming it is the only way this path
  // flips the flag, so it can never be derived from `activated`.
  async requestEmailVerification(
    user: Pick<User, 'id' | 'email' | 'emailVerified'>
  ) {
    if (user.emailVerified === true) {
      return { sent: false, alreadyVerified: true };
    }
    if (isPlaceholderLoginEmail(user.email)) {
      throw new BadRequestException(
        'This account does not have a verifiable email address'
      );
    }
    if (!this._notificationService.hasEmailProvider()) {
      throw new BadRequestException('Email delivery is not configured');
    }

    const token = AuthChecker.signPurposeJWT(
      AUTH_TOKEN_PURPOSE.EMAIL_VERIFICATION,
      { id: user.id, email: user.email },
      EMAIL_VERIFICATION_TTL
    );
    await this._notificationService.sendEmail(
      user.email,
      'Verify your email address',
      `Confirm this address for your Postmill account. <br /><a href="${process.env.FRONTEND_URL}/auth/verify-email/${token}">Verify your email address</a><br />This link expires in 24 hours. If you did not request this, you can ignore this email.`
    );
    return { sent: true };
  }

  async verifyEmail(code: string) {
    let payload: { id?: string; email?: string; purpose?: string } | null;
    try {
      payload = AuthChecker.verifyJWT(code) as typeof payload;
    } catch {
      return false;
    }

    if (
      !payload?.id ||
      payload.purpose !== AUTH_TOKEN_PURPOSE.EMAIL_VERIFICATION ||
      typeof payload.email !== 'string' ||
      !payload.email
    ) {
      return false;
    }

    const user = await this._userService.getUserById(payload.id);
    if (!user || isPlaceholderLoginEmail(user.email)) {
      return false;
    }
    // The link was minted for the address on the account at request time; a
    // different address (or another account) must never be verified by it.
    if (user.email.toLowerCase() !== payload.email.toLowerCase()) {
      return false;
    }
    if (user.emailVerified === true) {
      return true;
    }

    await this._userService.verifyUserEmail(user.id);
    return true;
  }

  async resendActivationEmail(email: string) {
    const user = await this._userService.getUserByEmail(email);

    // Do not reveal whether an address is unknown or already activated:
    // every input resolves the same way and only a pending account sends mail.
    if (!user || user.activated) {
      return true;
    }

    const sessionId =
      (await this.newestActiveSessionId(user.id)) ??
      (await this.createSession(user.id, '', '')).sessionId;

    // Do NOT await the enqueue: only a pending account reaches this call, so
    // waiting for the mail provider would make it answer slower than an
    // unknown or already-activated address — the same timing leak this route
    // is meant to close. Delivery failures are logged, never surfaced.
    this._notificationService
      .sendEmail(
        user.email,
        'Activate your account',
        `Click <a href="${process.env.FRONTEND_URL}/auth/activate/${this.activationToken(user, sessionId)}">here</a> to activate your account`
      )
      .catch((err) =>
        Logger.warn(
          `Resend activation email failed: ${(err as Error)?.message ?? String(err)}`
        )
      );

    return true;
  }

  oauthLink(provider: string, query?: OAuthLinkQueryDto) {
    const providerInstance = this._providerManager.getProvider(provider);
    return providerInstance.generateLink(query);
  }

  /**
   * Remember a native client's PKCE challenge under the state just minted into
   * its authorize URL. The challenge is later checked against the verifier at
   * the versioned native exchange, keeping the cookieless flow bound to the
   * client that started it.
   */
  async storeNativeOAuthPkce(
    provider: string,
    state: string,
    codeChallenge: string
  ): Promise<void> {
    await storeOAuthPkceChallenge(
      ioRedis as unknown as OAuthPkceRedis,
      provider,
      state,
      codeChallenge
    );
  }

  private async verifyNativeOAuthPkce(
    provider: string,
    state: string | undefined,
    codeVerifier: string | undefined
  ): Promise<boolean> {
    if (
      typeof state !== 'string' ||
      !state ||
      state.length > OAUTH_STATE_MAX_LENGTH ||
      !isValidOAuthPkceVerifier(codeVerifier)
    ) {
      return false;
    }
    const expected = await getOAuthPkceChallenge(
      ioRedis as unknown as OAuthPkceRedis,
      provider,
      state
    );
    if (!expected) {
      return false;
    }
    const actual = crypto
      .createHash('sha256')
      .update(codeVerifier)
      .digest('base64url');
    const actualBuffer = Buffer.from(actual);
    const expectedBuffer = Buffer.from(expected);
    if (actualBuffer.length !== expectedBuffer.length) {
      return false;
    }
    return crypto.timingSafeEqual(actualBuffer, expectedBuffer);
  }

  private async hasNativeOAuthPkce(
    provider: string,
    state: string
  ): Promise<boolean> {
    return (
      (await getOAuthPkceChallenge(
        ioRedis as unknown as OAuthPkceRedis,
        provider,
        state
      )) !== null
    );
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
    state?: string,
    stateCookie?: string,
    addToOrg?: boolean | { orgId: string; role: 'USER' | 'ADMIN'; id: string; roleId?: string },
    ip = '',
    userAgent = '',
    exchangeOptions?: OAuthExchangeOptions
  ) {
    await this.assertProviderConfigured(provider);
    const providerInstance = this._providerManager.getProvider(provider);
    let token: string;
    try {
      // Browser OAuth login is bound to the browser that started it: the
      // authorize endpoint sets an HttpOnly cookie with the per-attempt state,
      // and the callback must echo that same state. A missing or mismatched
      // pair fails closed before the code is exchanged (login CSRF).
      //
      // Native clients cannot send that cookie. A native exchange proves the
      // binding with its own PKCE verifier, while existing native clients on
      // the legacy endpoint (cookieless, non-browser request) rely on the
      // server-side one-time state claim the provider adapter enforces in
      // getToken. A state that was started with PKCE always requires its
      // verifier — even when a matching state cookie is presented, since the
      // cookie value is the public state and cannot substitute for the
      // client-held verifier.
      if (requiresBrowserBoundOAuthState(provider)) {
        const validState =
          typeof state === 'string' &&
          state.length > 0 &&
          state.length <= OAUTH_STATE_MAX_LENGTH;
        const pkceBound =
          validState &&
          (await this.hasNativeOAuthPkce(provider, state as string));
        if (pkceBound || typeof exchangeOptions?.codeVerifier === 'string') {
          if (
            !(await this.verifyNativeOAuthPkce(
              provider,
              state,
              exchangeOptions?.codeVerifier
            ))
          ) {
            throw new OAuthLoginStateError(
              'Native login verifier is invalid or expired — restart the login'
            );
          }
        } else if (!oauthStateMatchesCookie(state, stateCookie)) {
          if (exchangeOptions?.legacyNative) {
            if (!validState) {
              throw new OAuthLoginStateError(
                'Login state is missing — restart the login'
              );
            }
          } else if (exchangeOptions?.native) {
            throw new OAuthLoginStateError(
              'Native login requires a PKCE verifier — restart the login'
            );
          } else {
            throw new OAuthLoginStateError(
              'Login state is missing or was not issued to this browser — restart the login'
            );
          }
        }
      }
      token = await providerInstance.getToken(code, redirectUri, state);
      if (typeof exchangeOptions?.codeVerifier === 'string' && state) {
        await clearOAuthPkceChallenge(
          ioRedis as unknown as OAuthPkceRedis,
          provider,
          state
        ).catch(() => undefined);
      }
    } catch (error) {
      const providerError = (error as { response?: { data?: { error?: string } } })
        ?.response?.data?.error;
      // A callback whose one-time login state is missing, forged, expired or
      // reused is a recoverable user error, not a 500.
      if (
        error instanceof OAuthLoginStateError ||
        (error as { code?: string })?.code === 'OAUTH_LOGIN_STATE_INVALID'
      ) {
        throw new BadRequestException(
          'Sign-in could not be completed. Please restart the sign-in and try again.'
        );
      }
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
    // unapproved signer, wallet's missing/expired/bad signature) — including a
    // one-time credential that was already consumed. getUser('') must never
    // reach the account lookup; fail with the recoverable 400, never a 500.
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
      // Same rule as loginOrRegisterProvider: never mint a callback JWT or
      // open a refresh session for a deactivated account. BadRequestException
      // keeps the OAuth callback a recoverable 400.
      if (!checkExists.activated) {
        throw new BadRequestException('User is not activated');
      }
      let addedOrg: UserOrganization | false = false;
      let inviteError: InviteJoinFailureReason | undefined;
      if (addToOrg && typeof addToOrg !== 'boolean') {
        // A stale invite (deleted role or org) must not block a normal sign-in.
        // addUserToOrg throws in those cases; treat it as a skipped join.
        let joinThrew = false;
        try {
          addedOrg = await this._organizationService.addUserToOrg(
            checkExists.id,
            addToOrg.id,
            addToOrg.orgId,
            addToOrg.role,
            addToOrg.roleId,
          );
        } catch (err) {
          Logger.warn(
            `Invite join failed at OAuth sign-in: ${(err as Error)?.message ?? String(err)}`,
            AuthService.name
          );
          addedOrg = false;
          joinThrew = true;
        }
        if (!addedOrg) {
          // A refused join (already-used invite / STARTER org) carries a reason
          // the login page can explain. An exception has no stable reason here.
          if (!joinThrew) {
            inviteError =
              (await this._organizationService.getInviteJoinFailureReason(
                addToOrg.id,
                addToOrg.orgId,
              )) ?? undefined;
          }
          Logger.warn(
            `Invite join skipped at OAuth sign-in: user=${checkExists.id} org=${addToOrg.orgId} reason=${inviteError ?? 'unknown'}`,
            AuthService.name
          );
        }
      }

      const { refreshToken, sessionId } = await this.createSession(
        checkExists.id,
        ip,
        userAgent
      );
      // Existing users sign in through this shorter path (not routeAuth), so
      // the upgrade has to happen here too.
      const verified = await this._upgradeProviderEmailVerification(
        checkExists,
        user
      );
      const jwt = await this.jwt(verified, sessionId);
      return {
        jwt,
        refreshToken,
        userId: verified.id,
        addedOrg,
        inviteError,
      };
    }

    // No account yet: this exchange is the only chance to verify the provider
    // credential, so burn it before minting the ticket. The ticket itself is
    // then redeemed exactly once by /auth/register or /auth/login.
    await this._consumeProviderToken(providerInstance, token);

    // The client must not receive the raw provider token — /auth/register and
    // /auth/login only accept this short-lived, provider-bound signed ticket.
    const loginTicket = await issueProviderLoginTicket(provider, user);

    // Providers whose identity can lack an email (Apple with a hidden relay
    // address) signal the register form to re-prompt for one; the user-supplied
    // email then arrives on the /auth/register body. (Separate return branches —
    // a conditional spread here defeats TS's union-member synthesis and breaks
    // destructuring at the controller.)
    if (!user.email) {
      return {
        token: loginTicket,
        userId: undefined as string | undefined,
        emailRequired: true as const,
        addedOrg: false as const,
      };
    }

    return {
      token: loginTicket,
      userId: undefined as string | undefined,
      addedOrg: false as const,
    };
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

    // Resolve the session owner BEFORE rotating: a deactivated account must not
    // receive a fresh JWT or a new refresh token, and an orphaned session must
    // not be rotated. A registration session created before email activation
    // keeps its token untouched, so the account can still log in once activated.
    const user = await this._userService.getUserById(session.userId);
    if (!user) {
      throw new Error('User not found');
    }
    if (!user.activated) {
      throw new Error('User is not activated');
    }

    // Rotate: generate new token, update session
    const newRefreshToken = this.generateRefreshToken();
    const newTokenHash = this.hashToken(newRefreshToken);

    const rotation = await this._userService.rotateSessionToken(
      session.userId,
      session.id,
      newTokenHash,
      session.tokenHash,
      ip,
      userAgent
    );
    if (!rotation.count) {
      throw new Error('Invalid refresh token');
    }
    const extension = await this._userService.extendSession(
      session.userId,
      session.id,
      dayjs().add(30, 'day').toDate()
    );
    if (extension.count !== 1) {
      throw new Error('Session is no longer active');
    }

    return {
      jwt: await this.jwt(user, session.id),
      refreshToken: newRefreshToken,
    };
  }

  async getUserSessions(userId: string, currentSessionId?: string) {
    const sessions = await this._userService.getUserSessions(userId);
    return sessions.map((session) => ({
      ...session,
      current: session.id === currentSessionId,
    }));
  }

  async revokeSession(userId: string, sessionId: string) {
    const session = await this._userService.getSessionById(sessionId);
    if (!session || session.userId !== userId) {
      throw new Error('Session not found');
    }
    await this._userService.revokeSession(userId, sessionId);
  }

  async revokeAllSessions(userId: string, currentSessionId?: string) {
    if (currentSessionId) {
      return this._userService.revokeAllSessionsExcept(userId, currentSessionId);
    }
    return this._userService.revokeAllUserSessions(userId);
  }

  async getCurrentSessionId(jwt?: string, refreshToken?: string) {
    if (!jwt) return undefined;
    const payload = AuthChecker.verifyJWT(jwt) as { id: string; sid?: string };
    if (payload.sid) return payload.sid;
    if (!refreshToken) return undefined;
    const session = await this._userService.findSessionByTokenHash(
      this.hashToken(refreshToken)
    );
    if (!session || session.userId !== payload.id || session.revokedAt) {
      return undefined;
    }
    return session.id;
  }

  async getSessionByTokenHash(tokenHash: string) {
    return this._userService.findSessionByTokenHash(tokenHash);
  }

  private async jwt(user: Partial<User> & Pick<User, 'id'>, sessionId?: string) {
    if (user.password) {
      delete user.password;
    }
    return AuthChecker.signJWT({
      ...user,
      ...(sessionId ? { sid: sessionId } : {}),
    });
  }
}
