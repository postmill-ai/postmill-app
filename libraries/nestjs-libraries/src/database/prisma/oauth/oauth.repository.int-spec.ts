import { describe, expect, inject, it } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import {
  PrismaRepository,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { OAuthRepository } from './oauth.repository';

describe('OAuthRepository (integration)', () => {
  it('rejects a refresh token from a revoked grant after the app is re-authorized', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const prismaRepository = new PrismaRepository<
      'oAuthApp' | 'oAuthAuthorization'
    >(prisma as unknown as PrismaService);
    const repository = new OAuthRepository(
      prismaRepository,
      prismaRepository
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const org = await prisma.organization.create({
      data: { name: `KAN-1358 org ${suffix}` },
    });
    const user = await prisma.user.create({
      data: { email: `kan-1358-${suffix}@example.test`, providerName: 'LOCAL' },
    });
    const app = await prisma.oAuthApp.create({
      data: {
        organizationId: org.id,
        name: 'KAN-1358 client',
        redirectUrl: 'https://client.example.test/callback',
        clientId: `pca_${suffix}`,
        clientSecret: `sha256:${suffix}`,
      },
    });

    try {
      // Approve: an authorization row with no credentials yet.
      const authorization = await repository.createAuthorization({
        oauthAppId: app.id,
        userId: user.id,
        organizationId: org.id,
        authorizationCode: `sha256:code-1-${suffix}`,
        codeExpiresAt: new Date(Date.now() + 60_000),
      });

      // Exchange: the first grant receives an access/refresh pair.
      await prisma.oAuthAuthorization.update({
        where: { id: authorization.id },
        data: {
          accessToken: `sha256:access-old-${suffix}`,
          tokenExpiresAt: new Date(Date.now() + 3_600_000),
          refreshToken: `sha256:refresh-old-${suffix}`,
          previousRefreshToken: `sha256:refresh-prev-${suffix}`,
          refreshTokenExpiresAt: new Date(Date.now() + 30 * 86_400_000),
        },
      });
      expect(
        await repository.findByRefreshToken(`sha256:refresh-old-${suffix}`)
      ).not.toBeNull();

      // Revoke: credentials are destroyed, not just flagged.
      await repository.revokeAuthorization(user.id, authorization.id);
      const revoked = await prisma.oAuthAuthorization.findUniqueOrThrow({
        where: { id: authorization.id },
      });
      expect(revoked.revokedAt).not.toBeNull();
      expect(revoked).toMatchObject({
        accessToken: null,
        tokenExpiresAt: null,
        refreshToken: null,
        previousRefreshToken: null,
        refreshTokenExpiresAt: null,
      });

      // Re-authorize without exchanging the new code.
      await repository.createAuthorization({
        oauthAppId: app.id,
        userId: user.id,
        organizationId: org.id,
        authorizationCode: `sha256:code-2-${suffix}`,
        codeExpiresAt: new Date(Date.now() + 60_000),
      });
      const reauthorized = await prisma.oAuthAuthorization.findUniqueOrThrow({
        where: { id: authorization.id },
      });
      expect(reauthorized).toMatchObject({
        authorizationCode: `sha256:code-2-${suffix}`,
        revokedAt: null,
        accessToken: null,
        tokenExpiresAt: null,
        refreshToken: null,
        previousRefreshToken: null,
        refreshTokenExpiresAt: null,
      });

      // The pre-revocation refresh token must never become valid again.
      expect(
        await repository.findByRefreshToken(`sha256:refresh-old-${suffix}`)
      ).toBeNull();
      expect(
        await repository.findByAccessToken(`sha256:access-old-${suffix}`)
      ).toBeNull();
    } finally {
      await prisma.oAuthAuthorization.deleteMany({
        where: { oauthAppId: app.id },
      });
      await prisma.oAuthApp.deleteMany({ where: { id: app.id } });
      await prisma.user.deleteMany({ where: { id: user.id } });
      await prisma.organization.deleteMany({ where: { id: org.id } });
    }
  });
});
