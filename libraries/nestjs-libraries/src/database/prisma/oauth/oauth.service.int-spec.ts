import crypto from 'node:crypto';
import { inject } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import {
  PrismaRepository,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { OAuthRepository } from './oauth.repository';
import { OAuthService } from './oauth.service';

const lookupHash = (value: string) =>
  `sha256:${crypto.createHash('sha256').update(value).digest('hex')}`;

describe('OAuthService refresh-token rotation (integration)', () => {
  it('allows exactly one of two concurrent refreshes with the same token', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const prismaService = prisma as unknown as PrismaService;
    const repository = new OAuthRepository(
      new PrismaRepository<'oAuthApp'>(prismaService),
      new PrismaRepository<'oAuthAuthorization'>(prismaService)
    );
    const service = new OAuthService(repository);
    const organizationId = 'oauth-rotation-org';
    const userId = 'oauth-rotation-user';
    const refreshToken = 'posr_concurrent_refresh';

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'OAuth rotation test' },
      });
      await prisma.user.create({
        data: {
          id: userId,
          email: 'oauth-rotation@example.com',
          providerName: 'LOCAL',
        },
      });
      await prisma.userOrganization.create({
        data: {
          userId,
          organizationId,
        },
      });
      const app = await repository.createApp(organizationId, {
        name: 'OAuth rotation app',
        redirectUrl: 'https://client.example/callback',
        clientId: 'oauth-rotation-client',
        clientSecret: lookupHash('oauth-rotation-secret'),
      });
      const authorization = await prisma.oAuthAuthorization.create({
        data: {
          oauthAppId: app.id,
          userId,
          organizationId,
          refreshToken: lookupHash(refreshToken),
          refreshTokenExpiresAt: new Date(Date.now() + 60_000),
        },
      });

      const findByRefreshToken = repository.findByRefreshToken.bind(repository);
      let completedReads = 0;
      let releaseReads!: () => void;
      const bothReadsComplete = new Promise<void>((resolve) => {
        releaseReads = resolve;
      });
      repository.findByRefreshToken = async (hash: string) => {
        const auth = await findByRefreshToken(hash);
        completedReads += 1;
        if (completedReads === 2) {
          releaseReads();
        }
        await bothReadsComplete;
        return auth;
      };

      const results = await Promise.allSettled([
        service.refreshAccessToken(
          refreshToken,
          'oauth-rotation-client',
          'oauth-rotation-secret'
        ),
        service.refreshAccessToken(
          refreshToken,
          'oauth-rotation-client',
          'oauth-rotation-secret'
        ),
      ]);

      expect(results.map((result) => result.status).sort()).toEqual([
        'fulfilled',
        'rejected',
      ]);
      const winner = results.find((result) => result.status === 'fulfilled');
      const loser = results.find((result) => result.status === 'rejected');
      expect(loser).toMatchObject({
        reason: {
          status: 400,
          response: { error: 'invalid_grant' },
        },
      });
      if (winner?.status !== 'fulfilled') {
        throw new Error('Expected one refresh to succeed');
      }

      const persisted = await prisma.oAuthAuthorization.findUniqueOrThrow({
        where: { id: authorization.id },
      });
      expect(persisted.accessToken).toBe(lookupHash(winner.value.access_token));
      expect(persisted.refreshToken).toBe(lookupHash(winner.value.refresh_token));
      expect(persisted.previousRefreshToken).toBe(lookupHash(refreshToken));
      expect(persisted.revokedAt).toBeNull();
    } finally {
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.user.deleteMany({ where: { id: userId } });
      await prisma.$disconnect();
    }
  });
});

describe('OAuthService.getOrgByOAuthToken (integration)', () => {
  it('fails closed once the granting membership is gone or disabled', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const service = new OAuthService(
      new OAuthRepository(
        new PrismaRepository<'oAuthApp'>(prisma as unknown as PrismaService),
        new PrismaRepository<'oAuthAuthorization'>(
          prisma as unknown as PrismaService
        )
      ),
      { assertFileAvailable: async () => undefined } as any
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const userId = `oauth-user-${suffix}`;
    const token = `pos_${suffix}`;
    let organizationId: string | undefined;

    try {
      const org = await prisma.organization.create({
        data: { name: 'OAuth membership test' },
      });
      organizationId = org.id;
      await prisma.user.create({
        data: { id: userId, email: `${userId}@example.com`, providerName: 'LOCAL' },
      });
      const membership = await prisma.userOrganization.create({
        data: { userId, organizationId: org.id },
      });
      const app = await prisma.oAuthApp.create({
        data: {
          organizationId: org.id,
          name: 'OAuth membership test app',
          redirectUrl: 'https://client.example.com/cb',
          clientId: `client-${suffix}`,
          clientSecret: 'secret',
        },
      });
      await prisma.oAuthAuthorization.create({
        data: {
          oauthAppId: app.id,
          userId,
          organizationId: org.id,
          accessToken: lookupHash(token),
          tokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
          scope: 'mcp:read',
        },
      });

      await expect(service.getOrgByOAuthToken(token)).resolves.toMatchObject({
        organizationId: org.id,
        userId,
      });

      await prisma.userOrganization.delete({ where: { id: membership.id } });
      await expect(service.getOrgByOAuthToken(token)).resolves.toBeNull();

      // A disabled seat is no access either — not a role fallback.
      await prisma.userOrganization.create({
        data: { userId, organizationId: org.id, disabled: true },
      });
      await expect(service.getOrgByOAuthToken(token)).resolves.toBeNull();
    } finally {
      await prisma.oAuthAuthorization.deleteMany({ where: { userId } });
      await prisma.userOrganization.deleteMany({ where: { userId } });
      await prisma.oAuthApp.deleteMany({
        where: { organizationId: organizationId ?? '__none__' },
      });
      await prisma.organization.deleteMany({
        where: { id: organizationId ?? '__none__' },
      });
      await prisma.user.deleteMany({ where: { id: userId } });
      await prisma.$disconnect();
    }
  });
});
