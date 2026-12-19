import { inject, vi } from 'vitest';
import crypto from 'crypto';
import { Provider } from '@prisma/client';
import { AuthService } from '@postmill-ai/backend/services/auth/auth.service';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { UsersRepository } from '../users/users.repository';
import { FederationRepository } from './federation.repository';
import { FederationService } from './federation.service';

const lookupHash = (value: string) =>
  `sha256:${crypto.createHash('sha256').update(value).digest('hex')}`;

describe('Pre-upgrade LOCAL account email re-verification (integration)', () => {
  it('starts unverified, then after the emailed link federation reports email_verified true', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const prismaService = prisma as unknown as PrismaService;
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const userId = `reverify-${suffix}`;
    const email = `${userId}@acme.com`;
    const accessToken = `posf_${suffix}`;
    const originalSecret = process.env.JWT_SECRET;
    const originalFrontend = process.env.FRONTEND_URL;
    process.env.JWT_SECRET = 'integration-email-verification-secret';
    process.env.FRONTEND_URL = 'https://app.example.com';
    let organizationId: string | undefined;

    try {
      const org = await prisma.organization.create({
        data: { name: 'Email re-verification test' },
      });
      organizationId = org.id;
      // The pre-v2.0 shape: a LOCAL account activated by its activation link
      // has no stored proof yet, so the new column defaulted to false.
      await prisma.user.create({
        data: {
          id: userId,
          email,
          providerName: Provider.LOCAL,
          activated: true,
          emailVerified: false,
        },
      });
      await prisma.userOrganization.create({
        data: { userId, organizationId: org.id },
      });
      await prisma.federationGrant.create({
        data: {
          userId,
          organizationId: org.id,
          redirectUri: 'https://store.example.com/cb',
          accessToken: lookupHash(accessToken),
          tokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
          scope: 'profile email org',
        },
      });

      const usersRepository = new UsersRepository(
        new PrismaRepository<'user'>(prismaService),
        new PrismaRepository<'session'>(prismaService),
        new PrismaRepository<'userProfile'>(prismaService),
        new PrismaRepository<'userOrganization'>(prismaService),
        new PrismaTransaction(prismaService)
      );
      const users = {
        getUserById: (id: string) => usersRepository.getUserById(id),
        verifyUserEmail: (id: string) =>
          usersRepository.verifyUserEmail(id),
      };
      const notifications = {
        hasEmailProvider: () => true,
        sendEmail: vi.fn().mockResolvedValue({ status: 'queued' }),
      };
      const authService = new AuthService(
        users as never,
        {} as never,
        notifications as never,
        {} as never
      );
      const federation = new FederationService(
        new FederationRepository(
          new PrismaRepository<'instanceIdentity'>(prismaService),
          new PrismaRepository<'federationGrant'>(prismaService)
        ),
        {
          encrypt: (value: string) => value,
          decrypt: (value: string) => value,
        } as any,
        { importDesign: async () => ({ id: 'design-1' }) } as any,
        {
          getEffectivePermissions: async () => ({
            role: 'owner',
            permissions: ['media:create', 'media:manage'],
          }),
        } as any
      );

      await expect(federation.getUserInfo(accessToken)).resolves.toMatchObject({
        email,
        email_verified: false,
      });

      const user = await prisma.user.findUniqueOrThrow({
        where: { id: userId },
      });
      await expect(
        authService.requestEmailVerification(user)
      ).resolves.toEqual({ sent: true });

      const html = notifications.sendEmail.mock.calls.at(-1)![2] as string;
      const verificationToken = html.match(
        /\/auth\/verify-email\/([^"]+)/
      )?.[1];
      expect(verificationToken).toBeTruthy();

      await expect(
        authService.verifyEmail(verificationToken!)
      ).resolves.toBe(true);
      await expect(
        prisma.user.findUniqueOrThrow({
          where: { id: userId },
          select: { emailVerified: true },
        })
      ).resolves.toEqual({ emailVerified: true });

      await expect(federation.getUserInfo(accessToken)).resolves.toMatchObject({
        email,
        email_verified: true,
      });
    } finally {
      await prisma.federationGrant.deleteMany({ where: { userId } });
      await prisma.userOrganization.deleteMany({ where: { userId } });
      await prisma.organization.deleteMany({
        where: { id: organizationId ?? '__none__' },
      });
      await prisma.user.deleteMany({ where: { id: userId } });
      await prisma.$disconnect();
      if (originalSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = originalSecret;
      if (originalFrontend === undefined) delete process.env.FRONTEND_URL;
      else process.env.FRONTEND_URL = originalFrontend;
    }
  });
});
