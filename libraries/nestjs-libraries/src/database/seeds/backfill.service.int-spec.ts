import { describe, expect, inject, it } from 'vitest';
import { StorageProviderType } from '@prisma/client';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import {
  PrismaRepository,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { MigrationLedgerRepository } from '@postmill-ai/nestjs-libraries/database/prisma/migration-ledger/migration-ledger.repository';
import { BackfillService } from './backfill.service';

const CUTOFF_KEY = 'backfill:Pinterest pin click rate percent:cutoff';
const MARKER_KEY = 'backfill:Pinterest pin click rate percent';

describe('BackfillService — Pinterest pin click rate percent (integration)', () => {
  it('converts a few thousand legacy rows once, keeps post-cutoff rows intact, and does nothing on a second run', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const ledger = new MigrationLedgerRepository(
      new PrismaRepository<'migrationLedger'>(prisma as unknown as PrismaService),
    );
    // The real PrismaService is just a PrismaClient; the test client can stand
    // in for it without constructing the Nest provider.
    const service = new BackfillService(prisma as unknown as PrismaService, ledger);

    await prisma.migrationLedger.deleteMany({
      where: { key: { in: [CUTOFF_KEY, MARKER_KEY] } },
    });
    const org = await prisma.organization.create({
      data: { name: 'KAN-2741 Pinterest backfill' },
    });
    // Keep tokens in the cut-over format so the unrelated legacy-secret scan
    // is a no-op for this fixture.
    const integration = await prisma.integration.create({
      data: {
        organizationId: org.id,
        internalId: 'kan-2741-pinterest',
        name: 'Pinterest',
        providerIdentifier: 'pinterest',
        type: 'social',
        token: 'v2:test-token',
      },
    });
    const post = await prisma.post.create({
      data: {
        organizationId: org.id,
        integrationId: integration.id,
        content: 'Pin',
        group: 'kan-2741',
      },
    });

    const recordedCutoff = new Date('2026-06-01T00:00:00.000Z');
    const legacyAt = new Date('2026-05-01T00:00:00.000Z');
    const v2At = new Date('2026-07-01T00:00:00.000Z');
    await prisma.migrationLedger.create({
      data: { key: CUTOFF_KEY, appliedAt: recordedCutoff },
    });

    const ROWS = 1500;
    const AFTER = 25;
    const day = (index: number) =>
      new Date(Date.UTC(2000, 0, 1) + index * 24 * 60 * 60 * 1000);

    await prisma.analyticsSnapshot.createMany({
      data: Array.from({ length: ROWS + AFTER }, (_, index) => ({
        organizationId: org.id,
        integrationId: integration.id,
        metric: 'pin_click_rate',
        value: index < ROWS ? 0.15 : 45,
        date: day(index),
        createdAt: index < ROWS ? legacyAt : v2At,
      })),
    });
    await prisma.postAnalyticsSnapshot.createMany({
      data: Array.from({ length: ROWS + AFTER }, (_, index) => ({
        organizationId: org.id,
        postId: post.id,
        integrationId: integration.id,
        metric: 'pin_click_rate',
        value: index < ROWS ? 0.2 : 45,
        date: day(index),
        createdAt: index < ROWS ? legacyAt : v2At,
      })),
    });
    await prisma.analyticsAnomaly.createMany({
      data: Array.from({ length: ROWS + AFTER }, (_, index) => ({
        organizationId: org.id,
        integrationId: integration.id,
        metric: 'pin_click_rate',
        date: day(index),
        value: index < ROWS ? 0.15 : 45,
        baseline: index < ROWS ? 0.1 : 40,
        deviation: 0.5,
        direction: 'spike',
        createdAt: index < ROWS ? legacyAt : v2At,
      })),
    });
    await prisma.analyticsAlertRule.createMany({
      data: Array.from({ length: ROWS + AFTER }, (_, index) => {
        const isAfter = index >= ROWS;
        const comparator = isAfter
          ? index % 2 === 0
            ? 'gte'
            : 'change_pct'
          : index % 3 === 0
            ? 'change_pct'
            : index % 2 === 0
              ? 'gte'
              : 'lte';
        return {
          organizationId: org.id,
          integrationId: integration.id,
          metric: 'pin_click_rate',
          comparator,
          threshold: comparator === 'change_pct' ? 30 : isAfter ? 45 : 0.1,
          updatedAt: isAfter ? v2At : legacyAt,
        };
      }),
    });

    await service.backfill();

    expect(
      await prisma.migrationLedger.findUnique({ where: { key: MARKER_KEY } }),
    ).not.toBeNull();
    expect(
      await prisma.migrationLedger.findUnique({ where: { key: CUTOFF_KEY } }),
    ).toMatchObject({ appliedAt: recordedCutoff });

    const snapshots = await prisma.analyticsSnapshot.findMany({
      where: { integrationId: integration.id },
      select: { value: true, createdAt: true },
    });
    expect(snapshots).toHaveLength(ROWS + AFTER);
    for (const row of snapshots) {
      expect(row.value).toBeCloseTo(
        row.createdAt.getTime() === legacyAt.getTime() ? 15 : 45,
      );
    }

    const postSnapshots = await prisma.postAnalyticsSnapshot.findMany({
      where: { postId: post.id },
      select: { value: true, createdAt: true },
    });
    expect(postSnapshots).toHaveLength(ROWS + AFTER);
    for (const row of postSnapshots) {
      expect(row.value).toBeCloseTo(
        row.createdAt.getTime() === legacyAt.getTime() ? 20 : 45,
      );
    }

    const anomalies = await prisma.analyticsAnomaly.findMany({
      where: { integrationId: integration.id },
      select: { value: true, baseline: true, createdAt: true },
    });
    expect(anomalies).toHaveLength(ROWS + AFTER);
    for (const row of anomalies) {
      const legacy = row.createdAt.getTime() === legacyAt.getTime();
      expect(row.value).toBeCloseTo(legacy ? 15 : 45);
      expect(row.baseline).toBeCloseTo(legacy ? 10 : 40);
    }

    const rules = await prisma.analyticsAlertRule.findMany({
      where: { integrationId: integration.id },
      select: { comparator: true, threshold: true, updatedAt: true },
    });
    expect(rules).toHaveLength(ROWS + AFTER);
    for (const rule of rules) {
      const legacy = rule.updatedAt.getTime() === legacyAt.getTime();
      if (rule.comparator === 'change_pct') {
        expect(rule.threshold).toBeCloseTo(30);
      } else {
        expect(rule.threshold).toBeCloseTo(legacy ? 10 : 45);
      }
    }

    // Second boot: the in-transaction marker is present, so even a newly
    // inserted pre-cutoff row is left alone.
    const lateLegacy = await prisma.analyticsSnapshot.create({
      data: {
        organizationId: org.id,
        integrationId: integration.id,
        metric: 'pin_click_rate',
        value: 0.15,
        date: day(ROWS + AFTER + 1),
        createdAt: legacyAt,
      },
    });
    const beforeSecondRun = await prisma.analyticsSnapshot.findMany({
      where: { integrationId: integration.id },
      orderBy: { id: 'asc' },
      select: { id: true, value: true },
    });

    await service.backfill();

    const afterSecondRun = await prisma.analyticsSnapshot.findMany({
      where: { integrationId: integration.id },
      orderBy: { id: 'asc' },
      select: { id: true, value: true },
    });
    expect(afterSecondRun).toEqual(beforeSecondRun);
    expect(
      (await prisma.analyticsSnapshot.findUniqueOrThrow({ where: { id: lateLegacy.id } }))
        .value,
    ).toBeCloseTo(0.15);

    await prisma.organization.delete({ where: { id: org.id } });
    await prisma.migrationLedger.deleteMany({
      where: { key: { in: [CUTOFF_KEY, MARKER_KEY] } },
    });
  });

  it('does not multiply a snapshot written after boot starts but before the click-rate step', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const ledger = new MigrationLedgerRepository(
      new PrismaRepository<'migrationLedger'>(prisma as unknown as PrismaService),
    );
    const service = new BackfillService(prisma as unknown as PrismaService, ledger);

    await prisma.migrationLedger.deleteMany({
      where: { key: { in: [CUTOFF_KEY, MARKER_KEY] } },
    });
    const org = await prisma.organization.create({
      data: { name: 'KAN-2824 Pinterest cutoff' },
    });
    const integration = await prisma.integration.create({
      data: {
        organizationId: org.id,
        internalId: 'kan-2824-pinterest',
        name: 'Pinterest',
        providerIdentifier: 'pinterest',
        type: 'social',
        token: 'v2:test-token',
      },
    });
    const snapshotDate = new Date('2026-06-02T00:00:00.000Z');

    // Simulate a v2-format row written by an early boot step: the cutoff is
    // already recorded at the start of backfill(), but the slower steps (and
    // the click-rate conversion) have not run yet.
    const originalBackfillRoles = (
      service as unknown as {
        backfillUserOrganizationRoles: (tx: unknown) => Promise<void>;
      }
    ).backfillUserOrganizationRoles.bind(service);
    (
      service as unknown as {
        backfillUserOrganizationRoles: (tx: unknown) => Promise<void>;
      }
    ).backfillUserOrganizationRoles = async (tx) => {
      await prisma.analyticsSnapshot.create({
        data: {
          organizationId: org.id,
          integrationId: integration.id,
          metric: 'pin_click_rate',
          value: 4.5,
          date: snapshotDate,
        },
      });
      return originalBackfillRoles(tx);
    };

    try {
      await service.backfill();

      const cutoffRow = await prisma.migrationLedger.findUniqueOrThrow({
        where: { key: CUTOFF_KEY },
      });
      const snapshot = await prisma.analyticsSnapshot.findUniqueOrThrow({
        where: {
          integrationId_metric_date: {
            integrationId: integration.id,
            metric: 'pin_click_rate',
            date: snapshotDate,
          },
        },
      });

      // The cutoff was recorded at boot start, before this row was written.
      expect(snapshot.createdAt.getTime()).toBeGreaterThanOrEqual(
        cutoffRow.appliedAt.getTime(),
      );
      expect(snapshot.value).toBeCloseTo(4.5);
    } finally {
      await prisma.organization.delete({ where: { id: org.id } });
      await prisma.migrationLedger.deleteMany({
        where: { key: { in: [CUTOFF_KEY, MARKER_KEY] } },
      });
      await prisma.$disconnect();
    }
  });

  it('records the first-attempt cutoff outside the conversion transaction', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const ledger = new MigrationLedgerRepository(
      new PrismaRepository<'migrationLedger'>(prisma as unknown as PrismaService),
    );
    const service = new BackfillService(prisma as unknown as PrismaService, ledger);

    await prisma.migrationLedger.deleteMany({
      where: { key: { in: [CUTOFF_KEY, MARKER_KEY] } },
    });
    const before = new Date();
    await service.backfill();
    const after = new Date();

    const cutoffRow = await prisma.migrationLedger.findUniqueOrThrow({
      where: { key: CUTOFF_KEY },
    });
    expect(cutoffRow.appliedAt.getTime()).toBeGreaterThanOrEqual(before.getTime());
    expect(cutoffRow.appliedAt.getTime()).toBeLessThanOrEqual(after.getTime());
  });
});

const PROVENANCE_REPAIR_KEY = 'backfill:file storage provenance repair';
const PROVENANCE_OLD_KEY = 'backfill:file storage provenance';

describe('BackfillService — file storage provenance full repair (KAN-2823)', () => {
  it('corrects a wrong non-NULL BYO provenance row once and does not run again', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const ledger = new MigrationLedgerRepository(
      new PrismaRepository<'migrationLedger'>(prisma as unknown as PrismaService),
    );
    const service = new BackfillService(
      prisma as unknown as PrismaService,
      ledger,
    );
    const originalFrontend = process.env.FRONTEND_URL;
    const originalStorageProvider = process.env.STORAGE_PROVIDER;
    process.env.FRONTEND_URL = 'https://app.example.com';
    delete process.env.STORAGE_PROVIDER;

    await prisma.migrationLedger.deleteMany({
      where: { key: { in: [PROVENANCE_REPAIR_KEY, PROVENANCE_OLD_KEY] } },
    });
    const org = await prisma.organization.create({
      data: { name: 'KAN-2823 provenance repair' },
    });
    try {
      const byo = await prisma.storageProviderConfig.create({
        data: {
          organizationId: org.id,
          type: StorageProviderType.CLOUDFLARE_R2,
          name: 'BYO',
          publicUrl: 'https://cdn.r2.example.com',
          bucket: 'byo-bucket',
          region: 'auto',
        },
      });
      const wrong = await prisma.file.create({
        data: {
          organizationId: org.id,
          name: 'video.mp4',
          path: 'https://app.example.com/uploads/org-1/video.mp4',
          storageProviderId: byo.id,
          type: 'video',
        },
      });

      await service.backfill();

      expect(
        await prisma.migrationLedger.findUnique({
          where: { key: PROVENANCE_REPAIR_KEY },
        }),
      ).not.toBeNull();
      expect(
        (
          await prisma.file.findUniqueOrThrow({ where: { id: wrong.id } })
        ).storageProviderId,
      ).toBeNull();

      // The one-time pass is ledger-gated: a row still stamped with the BYO id
      // is not rewritten on a later boot.
      await prisma.file.update({
        where: { id: wrong.id },
        data: { storageProviderId: byo.id },
      });
      await service.backfill();

      expect(
        (
          await prisma.file.findUniqueOrThrow({ where: { id: wrong.id } })
        ).storageProviderId,
      ).toBe(byo.id);
    } finally {
      await prisma.organization.deleteMany({ where: { id: org.id } });
      await prisma.migrationLedger.deleteMany({
        where: { key: { in: [PROVENANCE_REPAIR_KEY, PROVENANCE_OLD_KEY] } },
      });
      if (originalFrontend === undefined) delete process.env.FRONTEND_URL;
      else process.env.FRONTEND_URL = originalFrontend;
      if (originalStorageProvider === undefined) delete process.env.STORAGE_PROVIDER;
      else process.env.STORAGE_PROVIDER = originalStorageProvider;
      await prisma.$disconnect();
    }
  });

  it('leaves LOCAL-provenance rows untouched under an S3 platform base while repairing wrong BYO rows', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const ledger = new MigrationLedgerRepository(
      new PrismaRepository<'migrationLedger'>(prisma as unknown as PrismaService),
    );
    const service = new BackfillService(
      prisma as unknown as PrismaService,
      ledger,
    );
    const envKeys = [
      'FRONTEND_URL',
      'STORAGE_PROVIDER',
      'S3_ACCESS_KEY_ID',
      'S3_SECRET_ACCESS_KEY',
      'S3_BUCKET',
      'S3_REGION',
      'S3_PUBLIC_URL',
    ] as const;
    const originalEnv = Object.fromEntries(
      envKeys.map((key) => [key, process.env[key]]),
    );
    process.env.FRONTEND_URL = 'https://app.example.com';
    process.env.STORAGE_PROVIDER = 's3';
    process.env.S3_ACCESS_KEY_ID = 'key';
    process.env.S3_SECRET_ACCESS_KEY = 'secret';
    process.env.S3_BUCKET = 'platform-bucket';
    process.env.S3_REGION = 'us-east-1';
    process.env.S3_PUBLIC_URL = 'https://platform-bucket.example.com';

    await prisma.migrationLedger.deleteMany({
      where: { key: { in: [PROVENANCE_REPAIR_KEY, PROVENANCE_OLD_KEY] } },
    });
    const org = await prisma.organization.create({
      data: { name: 'KAN-2823 LOCAL provenance repair' },
    });
    try {
      const local = await prisma.storageProviderConfig.create({
        data: {
          organizationId: org.id,
          type: StorageProviderType.LOCAL,
          name: 'LOCAL',
        },
      });
      const byo = await prisma.storageProviderConfig.create({
        data: {
          organizationId: org.id,
          type: StorageProviderType.CLOUDFLARE_R2,
          name: 'BYO',
          publicUrl: 'https://cdn.r2.example.com',
          bucket: 'byo-bucket',
          region: 'auto',
        },
      });
      const localRow = await prisma.file.create({
        data: {
          organizationId: org.id,
          name: 'local.png',
          path: 'https://app.example.com/uploads/org-1/local.png',
          storageProviderId: local.id,
          type: 'image',
        },
      });
      const wrongByo = await prisma.file.create({
        data: {
          organizationId: org.id,
          name: 'video.mp4',
          path: 'https://app.example.com/uploads/org-1/video.mp4',
          storageProviderId: byo.id,
          type: 'video',
        },
      });

      await service.backfill();

      expect(
        (
          await prisma.file.findUniqueOrThrow({ where: { id: localRow.id } })
        ).storageProviderId,
      ).toBe(local.id);
      expect(
        (
          await prisma.file.findUniqueOrThrow({ where: { id: wrongByo.id } })
        ).storageProviderId,
      ).toBeNull();
    } finally {
      await prisma.organization.deleteMany({ where: { id: org.id } });
      await prisma.migrationLedger.deleteMany({
        where: { key: { in: [PROVENANCE_REPAIR_KEY, PROVENANCE_OLD_KEY] } },
      });
      for (const key of envKeys) {
        const value = originalEnv[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await prisma.$disconnect();
    }
  });
});
