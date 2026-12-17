import {
  PrismaRepository,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { Injectable } from '@nestjs/common';
import { Provider } from '@prisma/client';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { escapeLikePattern } from '@postmill-ai/helpers/utils/escape.like';
import { UserDetailDto } from '@postmill-ai/nestjs-libraries/dtos/users/user.details.dto';

@Injectable()
export class UsersRepository {
  constructor(
    private _user: PrismaRepository<'user'>,
    private _session: PrismaRepository<'session'>,
    private _profile: PrismaRepository<'userProfile'>,
    private _userOrganization: PrismaRepository<'userOrganization'>,
    private _transaction: PrismaTransaction
  ) {}

  getActiveOwnerMemberships() {
    return this._userOrganization.model.userOrganization.findMany({
      where: {
        disabled: false,
        roleRef: { key: 'owner', isSystem: true },
        user: { activated: true },
      },
      select: {
        user: {
          select: {
            id: true,
            email: true,
            lastOnline: true,
          },
        },
      },
      orderBy: { user: { lastOnline: 'desc' } },
    });
  }

  async getNamesByIds(ids: string[]): Promise<Map<string, string | null>> {
    const rows = await this._user.model.user.findMany({
      where: { id: { in: ids } },
      select: { id: true, profile: { select: { name: true } } },
    });
    return new Map(rows.map((r) => [r.id, r.profile?.name || null]));
  }

  // NOTE: not org-scoped — resolves users by id alone. Only call with ids already
  // obtained from an org-scoped row (e.g. a campaign's createdById). Do not pass
  // client-supplied ids, or it becomes a cross-org profile lookup.
  async getPublicProfilesByIds(
    ids: string[],
    includeEmail = false
  ): Promise<Map<string, { id: string; name: string | null; email?: string; avatarUrl: string | null }>> {
    const rows = await this._user.model.user.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        email: includeEmail,
        profile: {
          select: {
            name: true,
            lastName: true,
            avatarUrl: true,
            picture: { select: { path: true } },
          },
        },
      },
    });
    return new Map(
      rows.map((r) => {
        const fullName = [r.profile?.name, r.profile?.lastName]
          .filter(Boolean)
          .join(' ')
          .trim();
        return [
          r.id,
          {
            id: r.id,
            name: fullName || null,
            ...(includeEmail ? { email: r.email } : {}),
            avatarUrl: r.profile?.avatarUrl || r.profile?.picture?.path || null,
          },
        ];
      })
    );
  }

  getImpersonateUser(name: string) {
    return this._user.model.user.findMany({
      where: {
        OR: [
          {
            profile: {
              name: {
                contains: name,
              },
            },
          },
          {
            email: {
              contains: name,
            },
          },
          {
            id: {
              contains: name,
            },
          },
        ],
      },
      select: {
        id: true,
        email: true,
        profile: {
          select: {
            name: true,
          },
        },
      },
      take: 10,
    });
  }

  getUserById(id: string) {
    return this._user.model.user.findFirst({
      where: {
        id,
      },
      include: {
        profile: {
          select: {
            name: true,
            avatarUrl: true,
            timezone: true,
            picture: {
              select: {
                id: true,
                path: true,
              },
            },
          },
        },
      },
    });
  }

  async getUserByEmail(email: string) {
    if (!email) {
      return null;
    }

    const include = {
      profile: {
        select: {
          picture: {
            select: {
              id: true,
              path: true,
            },
          },
        },
      },
    } as const;

    // The exact address wins, so an account whose stored address differs from
    // another only by letter case keeps resolving to itself (activation links
    // carry the stored address).
    const exact = await this._user.model.user.findFirst({
      where: { email, providerName: Provider.LOCAL },
      include,
    });
    if (exact) {
      return exact;
    }

    // LOCAL registration stores the address lowercased. Fall back to a
    // case-insensitive match so login, password reset, and activation resend
    // find the account when the visitor types different casing. Oldest first
    // keeps the choice deterministic if older rows differ only by case.
    // Prisma renders `equals` with `mode: 'insensitive'` as ILIKE, so escape
    // the LIKE metacharacters: otherwise `%`/`_` in a typed address become
    // wildcards that can resolve a different account.
    return this._user.model.user.findFirst({
      where: {
        email: { equals: escapeLikePattern(email), mode: 'insensitive' },
        providerName: Provider.LOCAL,
      },
      include,
      orderBy: { createdAt: 'asc' },
    });
  }

  // Activation is the first moment the mailbox owner proves they control the
  // account, so it must be the moment the password is chosen. Replacing (not
  // merely verifying) whatever was stored at registration closes the
  // pre-registration takeover: a password chosen by whoever created the pending
  // account can never survive activation. Clicking the emailed activation link
  // also proves address ownership, so mark the address verified atomically.
  async activateUserWithPassword(id: string, password: string) {
    const { count } = await this._user.model.user.updateMany({
      where: {
        id,
        activated: false,
        providerName: Provider.LOCAL,
      },
      data: {
        activated: true,
        password: AuthService.hashPassword(password),
        emailVerified: true,
      },
    });
    return count === 1;
  }

  async activateUser(id: string) {
    return this._user.model.user.update({
      where: { id },
      data: { activated: true },
    });
  }

  verifyUserEmail(id: string) {
    return this._user.model.user.update({
      where: {
        id,
      },
      data: {
        emailVerified: true,
      },
    });
  }

  getUserByProvider(providerId: string, provider: Provider) {
    return this._user.model.user.findFirst({
      where: {
        providerId,
        providerName: provider,
      },
    });
  }

  updatePassword(id: string, password: string) {
    return this._user.model.user.update({
      where: {
        id,
        providerName: Provider.LOCAL,
      },
      data: {
        password: AuthService.hashPassword(password),
      },
    });
  }

  // Password reset must consume the token's bound password hash atomically:
  // two concurrent redemptions both pass the pre-update fingerprint check, but
  // only the request whose conditional update matches the old hash may write
  // the password or revoke sessions. Ordinary authenticated password changes
  // stay on updatePassword above.
  async resetPasswordWithToken(
    id: string,
    currentPasswordHash: string,
    password: string
  ): Promise<boolean> {
    const nextPasswordHash = AuthService.hashPassword(password);
    return this._transaction.model.$transaction(async (tx) => {
      const { count } = await tx.user.updateMany({
        where: {
          id,
          providerName: Provider.LOCAL,
          password: currentPasswordHash,
        },
        data: {
          password: nextPasswordHash,
        },
      });
      if (count !== 1) {
        return false;
      }
      await tx.session.updateMany({
        where: { userId: id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      return true;
    });
  }

  async getPersonal(userId: string) {
    const user = await this._user.model.user.findUnique({
      where: {
        id: userId,
      },
      select: {
        id: true,
        profile: {
          select: {
            name: true,
            lastName: true,
            bio: true,
            avatarUrl: true,
            timezone: true,
            preferredLanguage: true,
            pictureId: true,
            picture: {
              select: {
                id: true,
                path: true,
              },
            },
          },
        },
      },
    });

    if (!user) return null;

    return {
      id: user.id,
      name: user.profile?.name || null,
      lastName: user.profile?.lastName || null,
      bio: user.profile?.bio || null,
      avatarUrl: user.profile?.avatarUrl || null,
      timezone: user.profile?.timezone || null,
      preferredLanguage: user.profile?.preferredLanguage || null,
      picture: user.profile?.picture || null,
    };
  }

  async changePreferredLanguage(userId: string, preferredLanguage: string) {
    return this._profile.model.userProfile.upsert({
      where: { userId },
      create: { userId, preferredLanguage },
      update: { preferredLanguage },
    });
  }

  async changePersonal(userId: string, body: UserDetailDto) {
    await this._profile.model.userProfile.upsert({
      where: {
        userId,
      },
      create: {
        user: { connect: { id: userId } },
        name: body.fullname,
        lastName: body.lastName || null,
        bio: body.bio || null,
        timezone: body.timezone || null,
        picture: body.picture
          ? { connect: { id: body.picture.id } }
          : undefined,
      },
      update: {
        name: body.fullname,
        lastName: body.lastName || null,
        bio: body.bio || null,
        timezone: body.timezone || null,
        picture: body.picture
          ? { connect: { id: body.picture.id } }
          : undefined,
      },
    });
  }

  // ── Sessions ──

  async createSession(data: { userId: string; tokenHash: string; expiresAt: Date; ip: string; userAgent: string }) {
    return this._session.model.session.create({ data });
  }

  async getUserSessions(userId: string) {
    return this._session.model.session.findMany({
      where: {
        userId,
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      orderBy: { lastUsedAt: 'desc' },
      select: {
        id: true,
        userAgent: true,
        ip: true,
        createdAt: true,
        lastUsedAt: true,
        expiresAt: true,
      },
    });
  }

  async getSessionById(id: string) {
    return this._session.model.session.findUnique({ where: { id } });
  }

  async extendSession(id: string, userId: string, expiresAt: Date) {
    return this._session.model.session.updateMany({
      where: {
        id,
        userId,
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      data: { expiresAt },
    });
  }

  async findSessionByTokenHash(tokenHash: string) {
    return this._session.model.session.findUnique({ where: { tokenHash } });
  }

  async findSessionByPreviousTokenHash(previousTokenHash: string) {
    return this._session.model.session.findFirst({
      where: { previousTokenHash },
    });
  }

  async revokeSession(id: string, userId: string) {
    return this._session.model.session.update({
      where: { id, userId },
      data: { revokedAt: new Date() },
    });
  }

  async revokeAllSessionsExcept(userId: string, currentSessionId: string) {
    return this._session.model.session.updateMany({
      where: {
        userId,
        id: { not: currentSessionId },
        revokedAt: null,
      },
      data: { revokedAt: new Date() },
    });
  }

  async revokeAllUserSessions(userId: string) {
    return this._session.model.session.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  async rotateSessionToken(
    id: string,
    userId: string,
    newTokenHash: string,
    previousTokenHash: string,
    ip: string,
    userAgent: string
  ) {
    return this._session.model.session.updateMany({
      where: { id, userId, tokenHash: previousTokenHash, revokedAt: null },
      data: {
        tokenHash: newTokenHash,
        previousTokenHash,
        lastUsedAt: new Date(),
        ip,
        userAgent,
      },
    });
  }

  async cleanupExpiredSessions() {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

    return this._session.model.session.deleteMany({
      where: {
        OR: [
          { expiresAt: { lt: thirtyDaysAgo } },
          { revokedAt: { not: null, lt: sevenDaysAgo } },
        ],
      },
    });
  }

  // ── Profile ──

  async updateUserAvatar(userId: string, avatarUrl: string) {
    return this._profile.model.userProfile.upsert({
      where: { userId },
      create: { userId, avatarUrl },
      update: { avatarUrl },
    });
  }

  async getProfileByUserId(userId: string) {
    return this._profile.model.userProfile.findUnique({
      where: { userId },
      include: {
        picture: {
          select: {
            id: true,
            path: true,
          },
        },
      },
    });
  }
}
