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
