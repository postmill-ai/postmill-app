import { inject } from 'vitest';
import crypto from 'crypto';
import {
  PrismaRepository,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { FederationRepository } from './federation.repository';
import { FederationService } from './federation.service';

const lookupHash = (value: string) =>
  `sha256:${crypto.createHash('sha256').update(value).digest('hex')}`;

describe('FederationService membership checks (integration)', () => {
  it('fails closed once the granting membership is gone or disabled', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const service = new FederationService(
      new FederationRepository(
        new PrismaRepository<'instanceIdentity'>(
          prisma as unknown as PrismaService
        ),
        new PrismaRepository<'federationGrant'>(
          prisma as unknown as PrismaService
        )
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
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const userId = `federation-user-${suffix}`;
    const token = `posf_${suffix}`;
    let organizationId: string | undefined;

    try {
      const org = await prisma.organization.create({
        data: { name: 'Federation membership test' },
      });
      organizationId = org.id;
      await prisma.user.create({
        data: { id: userId, email: `${userId}@example.com`, providerName: 'LOCAL' },
      });
      const membership = await prisma.userOrganization.create({
        data: { userId, organizationId: org.id },
      });
      await prisma.federationGrant.create({
        data: {
          userId,
          organizationId: org.id,
          redirectUri: 'https://store.example.com/cb',
          accessToken: lookupHash(token),
          tokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
          scope: 'profile email org templates:install',
        },
      });

      await expect(service.getUserInfo(token)).resolves.toMatchObject({
        sub: userId,
        org: expect.objectContaining({ id: org.id }),
      });

      await prisma.userOrganization.delete({ where: { id: membership.id } });
      await expect(service.getUserInfo(token)).resolves.toBeNull();
      await expect(
        service.installTemplate(token, { originalname: 'template.pdesign' })
      ).rejects.toMatchObject({ status: 401, response: { error: 'invalid_token' } });

      // A disabled seat is no access either — not a role fallback.
      await prisma.userOrganization.create({
        data: { userId, organizationId: org.id, disabled: true },
      });
      await expect(service.getUserInfo(token)).resolves.toBeNull();
    } finally {
      await prisma.federationGrant.deleteMany({ where: { userId } });
      await prisma.userOrganization.deleteMany({ where: { userId } });
      await prisma.organization.deleteMany({
        where: { id: organizationId ?? '__none__' },
      });
      await prisma.user.deleteMany({ where: { id: userId } });
      await prisma.$disconnect();
    }
  });
});
