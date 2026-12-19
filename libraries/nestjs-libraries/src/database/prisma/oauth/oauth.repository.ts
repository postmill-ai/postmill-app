import { Injectable } from '@nestjs/common';
import { PrismaRepository } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';

@Injectable()
export class OAuthRepository {
  constructor(
    private _oauthApp: PrismaRepository<'oAuthApp'>,
    private _oauthAuth: PrismaRepository<'oAuthAuthorization'>
  ) {}

  getAppByOrgId(orgId: string) {
    return this._oauthApp.model.oAuthApp.findFirst({
      where: {
        organizationId: orgId,
        deletedAt: null,
      },
      include: {
        picture: true,
      },
    });
  }

  getAppByClientId(clientId: string) {
    return this._oauthApp.model.oAuthApp.findFirst({
      where: {
        clientId,
        deletedAt: null,
      },
      include: {
        picture: true,
      },
    });
  }

  createApp(
    orgId: string,
    data: {
      name: string;
      description?: string;
      pictureId?: string;
      redirectUrl: string;
      clientId: string;
      clientSecret: string;
    }
  ) {
    return this._oauthApp.model.oAuthApp.create({
      data: {
        organizationId: orgId,
        name: data.name,
        description: data.description,
        pictureId: data.pictureId,
        redirectUrl: data.redirectUrl,
        clientId: data.clientId,
        clientSecret: data.clientSecret,
      },
      include: {
        picture: true,
      },
    });
  }

  async updateApp(
    orgId: string,
    data: {
      name?: string;
      description?: string;
      pictureId?: string;
      redirectUrl?: string;
    }
  ) {
    const app = await this._oauthApp.model.oAuthApp.findFirst({
      where: {
        organizationId: orgId,
        deletedAt: null,
      },
    });
    if (!app) {
      return null;
    }
    const { count } = await this._oauthApp.model.oAuthApp.updateMany({
      where: { id: app.id, organizationId: orgId },
      data,
    });
    if (count === 0) {
      return null;
    }
    return this.getAppByOrgId(orgId);
  }

  async deleteApp(orgId: string) {
    const app = await this._oauthApp.model.oAuthApp.findFirst({
      where: {
        organizationId: orgId,
        deletedAt: null,
      },
    });
    if (!app) {
      return null;
    }
    const { count } = await this._oauthApp.model.oAuthApp.updateMany({
      where: { id: app.id, organizationId: orgId },
      data: {
        deletedAt: new Date(),
      },
    });
    if (count === 0) {
      return null;
    }
    return { id: app.id, deletedAt: new Date() };
  }

  async updateClientSecret(orgId: string, newSecret: string) {
    const app = await this._oauthApp.model.oAuthApp.findFirst({
      where: {
        organizationId: orgId,
        deletedAt: null,
      },
    });
    if (!app) {
      return null;
    }
    const { count } = await this._oauthApp.model.oAuthApp.updateMany({
      where: { id: app.id, organizationId: orgId },
      data: {
        clientSecret: newSecret,
      },
    });
    if (count === 0) {
      return null;
    }
    return { id: app.id };
  }

  createAuthorization(data: {
    oauthAppId: string;
    userId: string;
    organizationId: string;
    authorizationCode: string;
    codeExpiresAt: Date;
    redirectUri?: string;
    codeChallenge?: string;
    codeChallengeMethod?: string | null;
    scope?: string;
  }) {
    return this._oauthAuth.model.oAuthAuthorization.upsert({
      where: {
        oauthAppId_userId_organizationId: {
          oauthAppId: data.oauthAppId,
          userId: data.userId,
          organizationId: data.organizationId,
        },
      },
      create: {
        oauthAppId: data.oauthAppId,
        userId: data.userId,
        organizationId: data.organizationId,
        authorizationCode: data.authorizationCode,
        codeExpiresAt: data.codeExpiresAt,
        redirectUri: data.redirectUri,
        codeChallenge: data.codeChallenge,
        codeChallengeMethod: data.codeChallengeMethod,
        scope: data.scope,
      },
      update: {
        authorizationCode: data.authorizationCode,
        codeExpiresAt: data.codeExpiresAt,
        redirectUri: data.redirectUri,
        codeChallenge: data.codeChallenge,
        codeChallengeMethod: data.codeChallengeMethod,
        scope: data.scope,
        // A fresh authorization starts with no credentials. Clearing the
        // refresh token here (not just accessToken/revokedAt) guarantees a
        // re-authorization can never revive a token from a revoked grant.
        accessToken: null,
        tokenExpiresAt: null,
        refreshToken: null,
        previousRefreshToken: null,
        refreshTokenExpiresAt: null,
        revokedAt: null,
      },
    });
  }

  async findByCode(encryptedCode: string) {
    const authorization = await this._oauthAuth.model.oAuthAuthorization.findFirst({
      where: {
        authorizationCode: encryptedCode,
        revokedAt: null,
        user: { is: { activated: true } },
      },
      include: {
        user: {
          include: {
            organizations: true,
          },
        },
        organization: {
          select: {
            paymentId: true,
          },
        },
      },
    });

    return this.hasEnabledMembership(authorization) ? authorization : null;
  }

  exchangeCodeForToken(
    id: string,
    organizationId: string,
    userId: string,
    encryptedCode: string,
    encryptedToken: string,
    options?: {
      refreshToken?: string;
      tokenExpiresAt?: Date;
      refreshTokenExpiresAt?: Date;
      scope?: string;
    }
  ) {
    // Consumption is the write that decides the winner: the code hash must
    // still be on the row, so concurrent exchanges race on one UPDATE and only
    // the first can clear it. A loser gets count 0 and must not return tokens.
    return this._oauthAuth.model.oAuthAuthorization.updateMany({
      where: {
        id,
        organizationId,
        userId,
        authorizationCode: encryptedCode,
        revokedAt: null,
      },
      data: {
        accessToken: encryptedToken,
        authorizationCode: null,
        codeExpiresAt: null,
        ...(options?.refreshToken ? { refreshToken: options.refreshToken } : {}),
        ...(options?.tokenExpiresAt ? { tokenExpiresAt: options.tokenExpiresAt } : {}),
        ...(options?.refreshTokenExpiresAt ? { refreshTokenExpiresAt: options.refreshTokenExpiresAt } : {}),
        ...(options?.scope ? { scope: options.scope } : {}),
      },
    });
  }

  async findByAccessToken(encryptedToken: string) {
    const authorization = await this._oauthAuth.model.oAuthAuthorization.findFirst({
      where: {
        accessToken: encryptedToken,
        revokedAt: null,
        user: { is: { activated: true } },
        // Fail closed on expiry: a null tokenExpiresAt is a pre-v1.0.0 legacy
        // row and is treated as expired — an expired-or-undated-but-unrevoked
        // pos_ token must not authenticate forever.
        tokenExpiresAt: { gt: new Date() },
      },
      include: {
        organization: {
          include: {
            subscription: {
              select: {
                subscriptionTier: true,
                totalChannels: true,
                isLifetime: true,
                // PublicAuthMiddleware's liveness gate needs the teardown
                // markers too; a narrow select would make a lapsed row look live.
                deletedAt: true,
                gracePeriodEnd: true,
                cancelAt: true,
              },
            },
          },
        },
        // 1.1: load the granting user's org membership + role so the auth
        // middleware can map a pos_ token to the user's ACTUAL org role instead
        // of hard-coding SUPERADMIN. `scope` is a scalar column and is already
        // returned by findFirst — it drives per-route write-scope enforcement.
        user: {
          include: {
            organizations: {
              include: {
                roleRef: true,
              },
            },
          },
        },
      },
    });

    return this.hasEnabledMembership(authorization) ? authorization : null;
  }

  async findByRefreshToken(encryptedRefreshToken: string) {
    const authorization = await this._oauthAuth.model.oAuthAuthorization.findFirst({
      where: {
        refreshToken: encryptedRefreshToken,
        revokedAt: null,
        user: { is: { activated: true } },
      },
      include: {
        user: {
          include: {
            organizations: true,
          },
        },
      },
    });

    return this.hasEnabledMembership(authorization) ? authorization : null;
  }

  private hasEnabledMembership(
    authorization:
      | {
          organizationId: string;
          user: {
            activated: boolean;
            organizations: Array<{ organizationId: string; disabled: boolean }>;
          };
        }
      | null,
  ) {
    return (
      authorization?.user.activated &&
      authorization.user.organizations.some(
        (membership) =>
          membership.organizationId === authorization.organizationId &&
          !membership.disabled,
      )
    );
  }

  findByPreviousRefreshToken(encryptedRefreshToken: string) {
    return this._oauthAuth.model.oAuthAuthorization.findFirst({
      where: {
        previousRefreshToken: encryptedRefreshToken,
        revokedAt: null,
      },
    });
  }

  updateTokens(
    id: string,
    organizationId: string,
    userId: string,
    data: {
      accessToken: string;
      refreshToken: string;
      previousRefreshToken: string;
      tokenExpiresAt: Date;
      refreshTokenExpiresAt: Date;
    },
  ) {
    return this._oauthAuth.model.oAuthAuthorization.updateMany({
      where: {
        id,
        organizationId,
        userId,
        refreshToken: data.previousRefreshToken,
        revokedAt: null,
      },
      data: {
        accessToken: data.accessToken,
        refreshToken: data.refreshToken,
        previousRefreshToken: data.previousRefreshToken,
        tokenExpiresAt: data.tokenExpiresAt,
        refreshTokenExpiresAt: data.refreshTokenExpiresAt,
      },
    });
  }

  getApprovedApps(userId: string) {
    return this._oauthAuth.model.oAuthAuthorization.findMany({
      where: {
        userId,
        revokedAt: null,
        accessToken: { not: null },
      },
      include: {
        oauthApp: {
          include: {
            picture: true,
          },
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
    });
  }

  revokeAuthorization(userId: string, authId: string) {
    return this._oauthAuth.model.oAuthAuthorization.update({
      where: {
        id: authId,
        userId,
      },
      data: {
        // Revocation is permanent: destroy the credentials rather than only
        // flagging the row, so a later re-authorization cannot resurrect a
        // token that was issued before the revoke.
        revokedAt: new Date(),
        accessToken: null,
        tokenExpiresAt: null,
        refreshToken: null,
        previousRefreshToken: null,
        refreshTokenExpiresAt: null,
      },
    });
  }

  revokeAllForApp(oauthAppId: string) {
    return this._oauthAuth.model.oAuthAuthorization.updateMany({
      where: {
        oauthAppId,
        revokedAt: null,
      },
      data: {
        revokedAt: new Date(),
        accessToken: null,
        tokenExpiresAt: null,
        refreshToken: null,
        previousRefreshToken: null,
        refreshTokenExpiresAt: null,
      },
    });
  }
}
