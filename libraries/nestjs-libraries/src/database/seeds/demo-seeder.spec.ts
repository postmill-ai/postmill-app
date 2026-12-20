import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Logger } from '@nestjs/common';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { validateAnalyticsShareConfig } from '@postmill-ai/nestjs-libraries/dtos/analytics/analytics-share-config.dto';
import { PROVIDER_CAPABILITIES } from '@postmill-ai/provider-kernel';
import { DemoSeeder } from './demo-seeder';

// The cast contract the e2e personas bind to. e2e/tests/auth.setup.ts defaults
// member/free to demo-sam@solstice.demo and demo-priya@solstice.demo (env
// overrides still win), so a change here is a breaking change to the test suite
// — pinned deliberately rather than imported from the seeder's private CAST array.
const CAST = [
  { email: 'demo-jordan@solstice.demo', roleKey: 'editor' },
  { email: 'demo-sam@solstice.demo', roleKey: 'member' },
  { email: 'demo-priya@solstice.demo', roleKey: 'viewer' },
];

const ORG_ID = 'org-1';
const OWNER_ID = 'user-owner';

type Prisma = {
  user: { findFirst: any; create: any; update: any };
  userProfile: { upsert: any };
  appRole: { findFirst: any };
  userOrganization: { findFirst: any; create: any };
  organization: { updateMany: any };
  shortLink: { upsert: any };
  shortLinkSnapshot: { deleteMany: any; createMany: any };
  analyticsSnapshot: { deleteMany: any; createMany: any };
  postAnalyticsSnapshot: { deleteMany: any; createMany: any };
  analyticsAnomaly: { upsert: any };
  analyticsAlertRule: { upsert: any };
  analyticsShare: { upsert: any };
  socialComment: { upsert: any };
  postCommentRead: { findFirst: any; create: any };
};

const makePrisma = (): Prisma => {
  let n = 0;
  return {
    user: {
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockImplementation(async ({ data }: any) => ({
        id: `cast-${++n}`,
        ...data,
      })),
      update: vi.fn().mockImplementation(async ({ where, data }: any) => ({
        id: where.id,
        ...data,
      })),
    },
    userProfile: { upsert: vi.fn().mockResolvedValue(undefined) },
    appRole: {
      findFirst: vi
        .fn()
        .mockImplementation(async ({ where }: any) => ({ id: `role-${where.key}` })),
    },
    userOrganization: {
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue(undefined),
    },
    organization: { updateMany: vi.fn().mockResolvedValue(undefined) },
    shortLink: { upsert: vi.fn().mockResolvedValue(undefined) },
    shortLinkSnapshot: {
      deleteMany: vi.fn().mockResolvedValue(undefined),
      createMany: vi.fn().mockResolvedValue(undefined),
    },
    analyticsSnapshot: {
      deleteMany: vi.fn().mockResolvedValue(undefined),
      createMany: vi.fn().mockResolvedValue(undefined),
    },
    postAnalyticsSnapshot: {
      deleteMany: vi.fn().mockResolvedValue(undefined),
      createMany: vi.fn().mockResolvedValue(undefined),
    },
    analyticsAnomaly: { upsert: vi.fn().mockResolvedValue(undefined) },
    analyticsAlertRule: { upsert: vi.fn().mockResolvedValue(undefined) },
    analyticsShare: { upsert: vi.fn().mockResolvedValue(undefined) },
    socialComment: { upsert: vi.fn().mockResolvedValue(undefined) },
    postCommentRead: {
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue(undefined),
    },
  };
};

const makeSeeder = (
  prisma: Prisma,
  ledger?: { wasApplied: any; markApplied: any },
) =>
  new DemoSeeder(
    prisma as never,
    ledger as never,
    undefined as never,
    undefined as never,
    undefined as never,
    undefined as never,
    undefined as never,
  );

const seedCast = (seeder: DemoSeeder, prismaOrgId = ORG_ID) =>
  (seeder as any)._seedCast(prismaOrgId, OWNER_ID);

describe('DemoSeeder._seedCast', () => {
  let prisma: Prisma;
  let seeder: DemoSeeder;

  beforeEach(() => {
    prisma = makePrisma();
    seeder = makeSeeder(prisma);
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.DEV_SEED_DEMO_PASSWORD;
  });

  it('gives every cast member a password that verifies against the default', async () => {
    await seedCast(seeder);

    expect(prisma.user.create).toHaveBeenCalledTimes(CAST.length);
    CAST.forEach(({ email }, i) => {
      const { data } = prisma.user.create.mock.calls[i][0];
      expect(data.email).toBe(email);
      expect(data.password).toEqual(expect.any(String));
      // Not null, and a real bcrypt hash rather than the plaintext.
      expect(data.password).not.toBe('Test123!');
      expect(AuthService.comparePassword('Test123!', data.password)).toBe(true);
      expect(data.activated).toBe(true);
    });
  });

  it('honours DEV_SEED_DEMO_PASSWORD so owner and cast share one password', async () => {
    process.env.DEV_SEED_DEMO_PASSWORD = 'S3curePass!';
    await seedCast(seeder);

    for (const call of prisma.user.create.mock.calls) {
      expect(AuthService.comparePassword('S3curePass!', call[0].data.password)).toBe(true);
      expect(AuthService.comparePassword('Test123!', call[0].data.password)).toBe(false);
    }
  });

  it('backfills a null password on a cast row left by an earlier seeder version', async () => {
    prisma.user.findFirst.mockImplementation(async ({ where }: any) =>
      where.email === 'demo-jordan@solstice.demo'
        ? { id: 'legacy-jordan', email: where.email, password: null }
        : null
    );

    await seedCast(seeder);

    expect(prisma.user.update).toHaveBeenCalledTimes(1);
    const { where, data } = prisma.user.update.mock.calls[0][0];
    expect(where.id).toBe('legacy-jordan');
    expect(AuthService.comparePassword('Test123!', data.password)).toBe(true);
    expect(data.activated).toBe(true);
    // The other two were absent, so they take the create path.
    expect(prisma.user.create).toHaveBeenCalledTimes(2);
  });

  it('leaves an already-hashed cast password untouched', async () => {
    const existing = AuthService.hashPassword('Test123!');
    prisma.user.findFirst.mockResolvedValue({
      id: 'existing',
      email: 'demo-jordan@solstice.demo',
      password: existing,
    });

    await seedCast(seeder);

    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(prisma.user.create).not.toHaveBeenCalled();
  });

  it('keeps the editor/member/viewer role split the RBAC spec relies on', async () => {
    await seedCast(seeder);

    const roleKeys = prisma.appRole.findFirst.mock.calls.map((c: any) => c[0].where.key);
    expect(roleKeys).toEqual(CAST.map((c) => c.roleKey));

    const created = prisma.userOrganization.create.mock.calls.map((c: any) => c[0].data);
    expect(created).toHaveLength(CAST.length);
    created.forEach((d: any, i: number) => {
      expect(d.organizationId).toBe(ORG_ID);
      expect(d.roleId).toBe(`role-${CAST[i].roleKey}`);
      expect(d.disabled).toBe(false);
    });
  });
});

describe('DemoSeeder._seedShortLinks', () => {
  it('stores cumulative lifetime click levels for each link', async () => {
    const prisma = makePrisma();
    const seeder = makeSeeder(prisma);
    const posts = [
      { id: 'post-1', campaign: 'campaign-1', state: 'PUBLISHED' },
      { id: 'post-2', campaign: 'campaign-1', state: 'PUBLISHED' },
    ];

    await (seeder as any)._seedShortLinks(ORG_ID, posts, () => 0.5);

    const rows = prisma.shortLinkSnapshot.createMany.mock.calls[0][0].data;
    expect(rows).toHaveLength(28);
    const firstLink = rows.slice(0, 14).map((row: any) => row.clicks);
    const secondLink = rows.slice(14).map((row: any) => row.clicks);
    expect(firstLink.slice(0, 2)).toEqual([6, 13]);
    expect(secondLink.slice(0, 2)).toEqual([9, 19]);
    for (const clicks of [firstLink, secondLink]) {
      for (let i = 1; i < clicks.length; i++) {
        expect(clicks[i]).toBeGreaterThan(clicks[i - 1]);
      }
    }
  });
});

describe('DemoSeeder._seedAnalytics', () => {
  it('seeds an analytics share config accepted by the backend', async () => {
    const prisma = makePrisma();
    const seeder = makeSeeder(prisma);

    await (seeder as any)._seedAnalytics(
      ORG_ID,
      [{ id: 'integration-1', identifier: 'instagram' }],
      [],
      () => 0.5,
    );

    const { config } = prisma.analyticsShare.upsert.mock.calls[0][0].create;
    expect(validateAnalyticsShareConfig(config)).toEqual(config);
    expect(config).toEqual({ rangePreset: '30d' });
  });
});

describe('DemoSeeder._seedComments', () => {
  const posts = [
    { id: 'post-x', integrationId: 'int-x', identifier: 'x', state: 'PUBLISHED', offset: 0 },
    {
      id: 'post-tiktok',
      integrationId: 'int-tiktok',
      identifier: 'tiktok',
      state: 'PUBLISHED',
      offset: 0,
    },
    {
      id: 'post-youtube',
      integrationId: 'int-youtube',
      identifier: 'youtube',
      state: 'PUBLISHED',
      offset: 0,
    },
  ];

  it('only seeds comments for channels that advertise comments capability', async () => {
    const prisma = makePrisma();
    const seeder = makeSeeder(prisma);

    await (seeder as any)._seedComments(ORG_ID, OWNER_ID, [], [], posts, () => 0.5);

    const integrationIds = prisma.socialComment.upsert.mock.calls.map(
      ([{ where }]: any[]) =>
        where.integrationId_platformCommentId.integrationId as string,
    );
    expect(integrationIds.length).toBeGreaterThan(0);

    const identifierByIntegration = new Map(
      posts.map((post) => [post.integrationId, post.identifier]),
    );
    for (const integrationId of integrationIds) {
      const identifier = identifierByIntegration.get(integrationId);
      expect(identifier).toBeDefined();
      expect(PROVIDER_CAPABILITIES[identifier!]?.comments).toBe(true);
    }

    // TikTok has no comments capability, so no inbox threads may be seeded for it.
    expect(new Set(integrationIds)).toEqual(new Set(['int-x', 'int-youtube']));
  });
});

describe('DemoSeeder.seed', () => {
  let previousNodeEnv: string | undefined;

  beforeEach(() => {
    previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    vi.restoreAllMocks();
  });

  it('marks an already-seeded demo organization as setup complete before returning', async () => {
    const prisma = makePrisma();
    const ledger = {
      wasApplied: vi.fn().mockResolvedValue(true),
      markApplied: vi.fn(),
    };
    const seeder = makeSeeder(prisma, ledger);
    vi.spyOn(seeder as any, '_resolveOrCreateOrg').mockResolvedValue({
      orgId: ORG_ID,
      userId: OWNER_ID,
    });

    await seeder.seed();

    expect(prisma.organization.updateMany).toHaveBeenCalledWith({
      where: { id: ORG_ID, setupCompletedAt: null },
      data: { setupCompletedAt: expect.any(Date) },
    });
    expect(ledger.markApplied).not.toHaveBeenCalled();
  });
});

describe('DemoSeeder._seedShortLinks UTC days', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2024-01-01T23:30:00.000Z'));
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('stamps demo snapshots with UTC days on a non-UTC host', async () => {
    const prisma = {
      shortLink: { upsert: vi.fn().mockResolvedValue(undefined) },
      shortLinkSnapshot: {
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
        createMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
    };
    const seeder = makeSeeder(prisma as never);
    const posts = [{ id: 'post-1', campaign: true, state: 'PUBLISHED' }];

    await (seeder as any)._seedShortLinks(ORG_ID, posts, () => 0.5);

    const { data } = prisma.shortLinkSnapshot.createMany.mock.calls[0][0];
    expect(data).toHaveLength(14);
    data.forEach((row: any) =>
      expect(row.date.toISOString()).toMatch(/T00:00:00\.000Z$/),
    );
    expect(data[0].date.toISOString()).toBe('2023-12-19T00:00:00.000Z');
    expect(data[data.length - 1].date.toISOString()).toBe('2024-01-01T00:00:00.000Z');
  });
});
describe('DemoSeeder._seedAnalytics', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2024-01-15T23:30:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('stores channel and post snapshots on UTC days', async () => {
    const prisma = {
      analyticsSnapshot: {
        deleteMany: vi.fn().mockResolvedValue(undefined),
        createMany: vi.fn().mockResolvedValue(undefined),
      },
      postAnalyticsSnapshot: {
        deleteMany: vi.fn().mockResolvedValue(undefined),
        createMany: vi.fn().mockResolvedValue(undefined),
      },
      analyticsAnomaly: { upsert: vi.fn().mockResolvedValue(undefined) },
      analyticsAlertRule: { upsert: vi.fn().mockResolvedValue(undefined) },
      analyticsShare: { upsert: vi.fn().mockResolvedValue(undefined) },
    };
    const seeder = makeSeeder(prisma as unknown as Prisma);
    const posts = [
      {
        id: 'post-1',
        integrationId: 'int-1',
        state: 'PUBLISHED',
        offset: -1,
        views: 100,
        likes: 10,
        comments: 2,
        hero: true,
      },
    ];

    await (seeder as any)._seedAnalytics(
      ORG_ID,
      [{ id: 'int-1', identifier: 'instagram' }],
      posts,
      () => 0.5,
    );

    const channelRows = prisma.analyticsSnapshot.createMany.mock.calls[0][0].data;
    expect(channelRows[0].date).toEqual(new Date('2023-11-07T00:00:00.000Z'));
    expect(channelRows.at(-1).date).toEqual(new Date('2024-01-15T00:00:00.000Z'));

    const postRows = prisma.postAnalyticsSnapshot.createMany.mock.calls[0][0].data;
    expect(postRows[0].date).toEqual(new Date('2024-01-14T00:00:00.000Z'));
    expect(postRows.at(-1).date).toEqual(new Date('2024-01-15T00:00:00.000Z'));

    // The anomaly describes the spike row, so both must land on the same UTC
    // day — never a local day earlier than the row it points at.
    const anomaly = prisma.analyticsAnomaly.upsert.mock.calls[0][0].create;
    expect(anomaly.date).toEqual(new Date('2024-01-10T00:00:00.000Z'));
    expect(
      channelRows.some(
        (row: any) =>
          row.integrationId === 'int-1' &&
          row.metric === 'views' &&
          row.date.getTime() === anomaly.date.getTime()
      )
    ).toBe(true);
  });
});
