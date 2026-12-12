import {
  afterEach,
  beforeEach,
  describe,
  expect,
  inject,
  it,
} from 'vitest';
import { PrismaClient } from '@prisma/client';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { OrgAiSettingsRepository } from './ai-settings/org-ai-settings.repository';
import { OrgMediaProviderSettingsRepository } from './media-providers/org-media-provider-settings.repository';
import { OrgShortLinkSettingsRepository } from './short-links/org-shortlink-settings.repository';

function makeRepositories(prisma: PrismaClient) {
  const service = prisma as unknown as PrismaService;
  const transaction = new PrismaTransaction(service);
  return {
    ai: new OrgAiSettingsRepository(
      new PrismaRepository<'aIOrgProviderConfig'>(service),
      transaction,
    ),
    media: new OrgMediaProviderSettingsRepository(
      new PrismaRepository<'mediaProviderConfig'>(service),
      transaction,
    ),
    shortlink: new OrgShortLinkSettingsRepository(
      new PrismaRepository<'orgShortLinkConfig'>(service),
      new PrismaRepository<'shortLink'>(service),
      new PrismaRepository<'shortLinkSnapshot'>(service),
      transaction,
    ),
  };
}

describe('provider activation atomicity (integration)', () => {
  let prisma: PrismaClient;
  let repositories: ReturnType<typeof makeRepositories>;
  let organizationId: string;
  let suffix = 0;

  beforeEach(async () => {
    prisma = getTestPrisma(inject('dbUrl' as any));
    repositories = makeRepositories(prisma);
    organizationId = `activation-org-${process.pid}-${Date.now()}-${suffix++}`;
    await prisma.organization.create({
      data: { id: organizationId, name: 'Activation atomicity test' },
    });
  });

  afterEach(async () => {
    await prisma.organization
      .delete({ where: { id: organizationId } })
      .catch(() => undefined);
    await prisma.$disconnect();
  });

  async function assertExactlyOneActive(
    read: () => Promise<Array<{ identifier: string; isActive: boolean }>>,
  ) {
    const active = (await read()).filter((config) => config.isActive);
    expect(active).toHaveLength(1);
  }

  it('serializes concurrent AI activations to exactly one active row', async () => {
    await prisma.aIOrgProviderConfig.createMany({
      data: [
        { organizationId, identifier: 'alpha', version: 'v1', enabled: true, isActive: true },
        { organizationId, identifier: 'beta', version: 'v1', enabled: true, isActive: false },
      ],
    });

    const attempts = await Promise.allSettled(
      Array.from({ length: 8 }, (_, index) =>
        repositories.ai.setActive(organizationId, index % 2 === 0 ? 'alpha' : 'beta'),
      ),
    );

    expect(attempts.every((attempt) => attempt.status === 'fulfilled')).toBe(true);
    await assertExactlyOneActive(() =>
      prisma.aIOrgProviderConfig.findMany({
        where: { organizationId },
        select: { identifier: true, isActive: true },
      }),
    );
  });

  it('restores the prior AI provider when the target update fails', async () => {
    await prisma.aIOrgProviderConfig.create({
      data: { organizationId, identifier: 'alpha', version: 'v1', enabled: true, isActive: true },
    });

    await expect(
      repositories.ai.setActive(organizationId, 'missing', 'v1'),
    ).rejects.toThrow();

    const active = await prisma.aIOrgProviderConfig.findMany({
      where: { organizationId, isActive: true },
      select: { identifier: true, isActive: true },
    });
    expect(active).toEqual([{ identifier: 'alpha', isActive: true }]);
  });

  it('serializes concurrent media activations to exactly one active row', async () => {
    await prisma.mediaProviderConfig.createMany({
      data: [
        { organizationId, identifier: 'alpha', version: 'v1', enabled: true, isActive: true },
        { organizationId, identifier: 'beta', version: 'v1', enabled: true, isActive: false },
      ],
    });

    const attempts = await Promise.allSettled(
      Array.from({ length: 8 }, (_, index) =>
        repositories.media.setActive(organizationId, index % 2 === 0 ? 'alpha' : 'beta'),
      ),
    );

    expect(attempts.every((attempt) => attempt.status === 'fulfilled')).toBe(true);
    await assertExactlyOneActive(() =>
      prisma.mediaProviderConfig.findMany({
        where: { organizationId },
        select: { identifier: true, isActive: true },
      }),
    );
  });

  it('restores the prior media provider when the target update fails', async () => {
    await prisma.mediaProviderConfig.create({
      data: { organizationId, identifier: 'alpha', version: 'v1', enabled: true, isActive: true },
    });

    await expect(
      repositories.media.setActive(organizationId, 'missing', 'v1'),
    ).rejects.toThrow();

    const active = await prisma.mediaProviderConfig.findMany({
      where: { organizationId, isActive: true },
      select: { identifier: true, isActive: true },
    });
    expect(active).toEqual([{ identifier: 'alpha', isActive: true }]);
  });

  it('serializes concurrent short-link activations to exactly one active row', async () => {
    await prisma.orgShortLinkConfig.createMany({
      data: [
        {
          organizationId,
          identifier: 'alpha',
          version: 'v1',
          enabled: true,
          isActive: true,
          accountFingerprint: 'alpha',
        },
        {
          organizationId,
          identifier: 'beta',
          version: 'v1',
          enabled: true,
          isActive: false,
          accountFingerprint: 'beta',
        },
      ],
    });

    const attempts = await Promise.allSettled(
      Array.from({ length: 8 }, (_, index) =>
        repositories.shortlink.setActive(organizationId, index % 2 === 0 ? 'alpha' : 'beta'),
      ),
    );

    expect(attempts.every((attempt) => attempt.status === 'fulfilled')).toBe(true);
    await assertExactlyOneActive(() =>
      prisma.orgShortLinkConfig.findMany({
        where: { organizationId },
        select: { identifier: true, isActive: true },
      }),
    );
  });

  it('keeps the prior short-link provider when the target does not exist', async () => {
    await prisma.orgShortLinkConfig.create({
      data: {
        organizationId,
        identifier: 'alpha',
        version: 'v1',
        enabled: true,
        isActive: true,
        accountFingerprint: 'alpha',
      },
    });

    await expect(
      repositories.shortlink.setActive(organizationId, 'missing'),
    ).rejects.toThrow('Configuration not found');

    const active = await prisma.orgShortLinkConfig.findMany({
      where: { organizationId, isActive: true },
      select: { identifier: true, isActive: true },
    });
    expect(active).toEqual([{ identifier: 'alpha', isActive: true }]);
  });
});
