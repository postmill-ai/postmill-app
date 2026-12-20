import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { Readable } from 'node:stream';
import sharp from 'sharp';
import { Prisma } from '@prisma/client';
import { BackfillService } from './backfill.service';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { accountFingerprint } from '@postmill-ai/nestjs-libraries/utils/account-fingerprint';
import { UPLOAD_LIMITS } from '@postmill-ai/nestjs-libraries/upload/upload-limits';

const TEST_JWT_SECRET = 'test-jwt-secret-for-backfill-fingerprints';

// Real crypto: stored credentials are `v2:` GCM blobs, as in production.
const encryptCredentials = (credentials: Record<string, string>) => {
  process.env.JWT_SECRET = TEST_JWT_SECRET;
  return AuthService.fixedEncryption(JSON.stringify(credentials));
};
import { inngest } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { safeFetch } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';

vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({
  safeFetch: vi.fn(),
}));

type Tx = {
  appRole: { findMany: ReturnType<typeof vi.fn> };
  user: {
    findMany: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
  };
  userOrganization: {
    groupBy: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
  };
  aIBrandProfile: { updateMany: ReturnType<typeof vi.fn> };
  storageProviderConfig: {
    findMany: ReturnType<typeof vi.fn>;
    findFirst: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
  };
  fileFolder: { updateMany: ReturnType<typeof vi.fn> };
  orgShortLinkConfig: {
    findMany: ReturnType<typeof vi.fn>;
    findFirst: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
  };
  aISystemSettings: {
    findFirst: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
  };
  aIOrgProviderConfig: {
    findMany: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
  };
  mediaProviderConfig: {
    upsert: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
  };
  orgDefaultModel: { updateMany: ReturnType<typeof vi.fn> };
  organization: { updateMany: ReturnType<typeof vi.fn> };
  post: {
    findMany: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
    findFirst: ReturnType<typeof vi.fn>;
  };
  analyticsSnapshot: {
    findMany: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
  };
  postAnalyticsSnapshot: {
    findMany: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
  };
  analyticsAnomaly: {
    findMany: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
  };
  analyticsAlertRule: {
    findMany: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
    deleteMany: ReturnType<typeof vi.fn>;
  };
  migrationLedger: {
    create: ReturnType<typeof vi.fn>;
    createMany: ReturnType<typeof vi.fn>;
    findUnique: ReturnType<typeof vi.fn>;
  };
  $queryRaw: ReturnType<typeof vi.fn>;
  $executeRaw: ReturnType<typeof vi.fn>;
  file: {
    findMany: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
  };
  // legacy secret re-encryption targets not already listed above
  // (findMany returns [] = nothing to rewrite)
  integration: { findMany: ReturnType<typeof vi.fn>; updateMany: ReturnType<typeof vi.fn> };
  orgProviderConfiguration: { findMany: ReturnType<typeof vi.fn>; updateMany: ReturnType<typeof vi.fn> };
  contentPackConfig: { findMany: ReturnType<typeof vi.fn>; updateMany: ReturnType<typeof vi.fn> };
  orgVpnConfig: { findMany: ReturnType<typeof vi.fn>; updateMany: ReturnType<typeof vi.fn> };
  authProviderConfig: { findMany: ReturnType<typeof vi.fn>; updateMany: ReturnType<typeof vi.fn> };
  usedCodes: { findMany: ReturnType<typeof vi.fn> };
  templateStoreSubmission: {
    findMany: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
  };
  notificationDigestQueue: { deleteMany: ReturnType<typeof vi.fn> };
  notificationDigestDelivery: { deleteMany: ReturnType<typeof vi.fn> };
};

const makeTx = (): Tx => ({
  appRole: { findMany: vi.fn().mockResolvedValue([]) },
  user: {
    findMany: vi.fn().mockResolvedValue([]),
    updateMany: vi.fn().mockResolvedValue({ count: 0 }),
  },
  userOrganization: {
    groupBy: vi.fn().mockResolvedValue([]),
    findMany: vi.fn().mockResolvedValue([]),
    update: vi.fn(),
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
  },
  aIBrandProfile: { updateMany: vi.fn() },
  storageProviderConfig: {
    findMany: vi.fn().mockResolvedValue([]),
    findFirst: vi.fn().mockResolvedValue(null),
    update: vi.fn(),
    updateMany: vi.fn().mockResolvedValue({ count: 0 }),
  },
  fileFolder: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
  orgShortLinkConfig: {
    findMany: vi.fn().mockResolvedValue([]),
    findFirst: vi.fn().mockResolvedValue(null),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  aISystemSettings: {
    findFirst: vi.fn().mockResolvedValue(null),
    findMany: vi.fn().mockResolvedValue([]),
    updateMany: vi.fn(),
  },
  aIOrgProviderConfig: { findMany: vi.fn().mockResolvedValue([]), updateMany: vi.fn() },
  mediaProviderConfig: { upsert: vi.fn(), findMany: vi.fn().mockResolvedValue([]), updateMany: vi.fn() },
  orgDefaultModel: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
  organization: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
  post: {
    findMany: vi.fn().mockResolvedValue([]),
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    findFirst: vi.fn().mockResolvedValue(null),
  },
  analyticsSnapshot: {
    findMany: vi.fn().mockResolvedValue([]),
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
  },
  postAnalyticsSnapshot: {
    findMany: vi.fn().mockResolvedValue([]),
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
  },
  analyticsAnomaly: {
    findMany: vi.fn().mockResolvedValue([]),
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
  },
  analyticsAlertRule: {
    findMany: vi.fn().mockResolvedValue([]),
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
  },
  migrationLedger: {
    create: vi.fn().mockResolvedValue({}),
    createMany: vi.fn().mockResolvedValue({ count: 1 }),
    findUnique: vi.fn().mockResolvedValue({
      appliedAt: new Date('2026-12-12T12:00:00Z'),
    }),
  },
  $queryRaw: vi.fn().mockResolvedValue([{ now: new Date('2026-12-12T12:00:00Z') }]),
  $executeRaw: vi.fn().mockResolvedValue(0),
  integration: { findMany: vi.fn().mockResolvedValue([]), updateMany: vi.fn() },
  orgProviderConfiguration: { findMany: vi.fn().mockResolvedValue([]), updateMany: vi.fn() },
  contentPackConfig: { findMany: vi.fn().mockResolvedValue([]), updateMany: vi.fn() },
  orgVpnConfig: { findMany: vi.fn().mockResolvedValue([]), updateMany: vi.fn() },
  authProviderConfig: { findMany: vi.fn().mockResolvedValue([]), updateMany: vi.fn() },
  file: {
    findMany: vi.fn().mockResolvedValue([]),
    updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    update: vi.fn(),
  },
  usedCodes: { findMany: vi.fn().mockResolvedValue([]) },
  templateStoreSubmission: {
    findMany: vi.fn().mockResolvedValue([]),
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
  },
  notificationDigestQueue: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
  notificationDigestDelivery: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
});

const makeService = (tx: Tx, ledger?: unknown) => {
  // One-time steps that do slow per-row work run on the client directly (no
  // interactive transaction); the others still receive `tx` as their callback
  // argument. Give the client its own empty delegates so per-test fixtures on
  // `tx` (e.g. RAG orgs) cannot leak into the re-encryption/file-size scans.
  const emptyDelegate = () => ({
    findMany: vi.fn().mockResolvedValue([]),
    update: vi.fn(),
    updateMany: vi.fn(),
  });
  const prisma = {
    ...tx,
    integration: emptyDelegate(),
    orgProviderConfiguration: emptyDelegate(),
    aIOrgProviderConfig: emptyDelegate(),
    aISystemSettings: emptyDelegate(),
    storageProviderConfig: emptyDelegate(),
    orgShortLinkConfig: emptyDelegate(),
    mediaProviderConfig: emptyDelegate(),
    contentPackConfig: emptyDelegate(),
    orgVpnConfig: emptyDelegate(),
    authProviderConfig: emptyDelegate(),
    file: { ...emptyDelegate(), update: vi.fn() },
    $transaction: vi.fn(async (fn: (tx: Tx) => Promise<void>) => fn(tx)),
  };
  return new BackfillService(prisma as never, ledger as never);
};

describe('BackfillService — blank provider identity reconciliation (KAN-2740)', () => {
  it('normalizes blank providerId rows to NULL and re-scans every boot', async () => {
    const tx = makeTx();
    tx.user.updateMany.mockResolvedValue({ count: 2 });

    await makeService(tx).backfill();
    await makeService(tx).backfill();

    expect(tx.user.updateMany).toHaveBeenCalledTimes(2);
    expect(tx.user.updateMany).toHaveBeenCalledWith({
      where: { providerId: '' },
      data: { providerId: null },
    });
  });
});

describe('BackfillService — ragSettings.mediaProviders migration', () => {
  let tx: Tx;

  beforeEach(() => {
    tx = makeTx();
  });

  it('migrates blob entries to MediaProviderConfig and strips the blob key', async () => {
    const ragSettings = JSON.stringify({
      someRagKey: { keep: true },
      mediaProviders: {
        openai: { enabled: true, operations: ['image'], c2paAvailable: false },
      },
    });
    tx.aISystemSettings.findFirst.mockResolvedValue({
      id: 'settings-1',
      ragSettings,
    });
    tx.aIOrgProviderConfig.findMany.mockResolvedValue([
      { organizationId: 'org-1' },
    ]);

    await makeService(tx).backfill();

    expect(tx.mediaProviderConfig.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId_identifier_version: {
            organizationId: 'org-1',
            identifier: 'openai',
            version: 'v1',
          },
        },
        create: expect.objectContaining({ enabled: true }),
      })
    );

    // Step 7: the blob key is removed, other rag settings are preserved. The
    // write is a compare-and-set on the blob value that was read.
    expect(tx.aISystemSettings.updateMany).toHaveBeenCalledTimes(1);
    const updateArg = tx.aISystemSettings.updateMany.mock.calls[0][0];
    expect(updateArg.where).toEqual({ id: 'settings-1', ragSettings });
    const rewritten = JSON.parse(updateArg.data.ragSettings);
    expect(rewritten.mediaProviders).toBeUndefined();
    expect(rewritten.someRagKey).toEqual({ keep: true });
  });

  it('keeps a newer blob when it changes between the read and the strip', async () => {
    tx.aISystemSettings.findFirst.mockResolvedValue({
      id: 'settings-1',
      ragSettings: JSON.stringify({
        mediaProviders: { openai: { enabled: true } },
      }),
    });
    // The row was saved again while the providers were being copied: the
    // compare-and-set predicate matches nothing.
    tx.aISystemSettings.updateMany.mockResolvedValue({ count: 0 });

    await expect(makeService(tx).backfill()).resolves.toBeUndefined();

    expect(tx.aISystemSettings.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'settings-1',
        ragSettings: JSON.stringify({
          mediaProviders: { openai: { enabled: true } },
        }),
      },
      data: { ragSettings: JSON.stringify({}) },
    });
  });

  it('is a no-op when the blob key is absent (idempotent after the strip)', async () => {
    tx.aISystemSettings.findFirst.mockResolvedValue({
      id: 'settings-1',
      ragSettings: JSON.stringify({ someRagKey: { keep: true } }),
    });

    await makeService(tx).backfill();

    expect(tx.mediaProviderConfig.upsert).not.toHaveBeenCalled();
    expect(tx.aISystemSettings.updateMany).not.toHaveBeenCalled();
  });

  it('is a no-op when there are no AI system settings', async () => {
    await makeService(tx).backfill();
    expect(tx.mediaProviderConfig.upsert).not.toHaveBeenCalled();
    expect(tx.aISystemSettings.updateMany).not.toHaveBeenCalled();
  });

  it('ignores unparseable ragSettings without touching the row', async () => {
    tx.aISystemSettings.findFirst.mockResolvedValue({
      id: 'settings-1',
      ragSettings: 'not-json',
    });

    await makeService(tx).backfill();

    expect(tx.mediaProviderConfig.upsert).not.toHaveBeenCalled();
    expect(tx.aISystemSettings.updateMany).not.toHaveBeenCalled();
  });
});

describe('BackfillService — org AI budget caps migration', () => {
  let tx: Tx;

  beforeEach(() => {
    tx = makeTx();
  });

  it('moves each perOrgCaps slice onto the Organization columns, normalizes a percent threshold, and strips the key', async () => {
    const budgetSettings = JSON.stringify({
      monthlyCap: 500,
      perOrgCaps: {
        'org-1': { monthly: 20, daily: 2, alertThresholdPct: 80 },
        'org-2': { monthly: 5, alertThresholdPct: 0.5 },
      },
    });
    tx.aISystemSettings.findFirst.mockResolvedValue({
      id: 'settings-1',
      budgetSettings,
    });

    await makeService(tx).backfill();

    expect(tx.organization.updateMany).toHaveBeenCalledTimes(2);
    expect(tx.organization.updateMany).toHaveBeenCalledWith({
      where: { id: 'org-1', aiBudgetMonthlyCap: null, aiBudgetDailyCap: null, aiBudgetAlertThresholdPct: null },
      data: { aiBudgetMonthlyCap: 20, aiBudgetDailyCap: 2, aiBudgetAlertThresholdPct: 0.8 },
    });
    expect(tx.organization.updateMany).toHaveBeenCalledWith({
      where: { id: 'org-2', aiBudgetMonthlyCap: null, aiBudgetDailyCap: null, aiBudgetAlertThresholdPct: null },
      data: { aiBudgetMonthlyCap: 5, aiBudgetDailyCap: null, aiBudgetAlertThresholdPct: 0.5 },
    });

    const updateArg = tx.aISystemSettings.updateMany.mock.calls.find(
      (c: any[]) => c[0]?.data?.budgetSettings !== undefined,
    )![0];
    expect(updateArg.where).toEqual({ id: 'settings-1', budgetSettings });
    const rewritten = JSON.parse(updateArg.data.budgetSettings);
    expect(rewritten.perOrgCaps).toBeUndefined();
    expect(rewritten.monthlyCap).toBe(500);
  });

  it('keeps a newer blob when it changes between the read and the strip', async () => {
    tx.aISystemSettings.findFirst.mockResolvedValue({
      id: 'settings-1',
      budgetSettings: JSON.stringify({
        perOrgCaps: { 'org-1': { monthly: 20 } },
      }),
    });
    tx.aISystemSettings.updateMany.mockResolvedValue({ count: 0 });

    await expect(makeService(tx).backfill()).resolves.toBeUndefined();

    expect(tx.aISystemSettings.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'settings-1',
        budgetSettings: JSON.stringify({
          perOrgCaps: { 'org-1': { monthly: 20 } },
        }),
      },
      data: { budgetSettings: JSON.stringify({}) },
    });
  });

  it('is a no-op without a perOrgCaps key', async () => {
    tx.aISystemSettings.findFirst.mockResolvedValue({
      id: 'settings-1',
      budgetSettings: JSON.stringify({ monthlyCap: 500 }),
    });

    await makeService(tx).backfill();

    expect(tx.organization.updateMany).not.toHaveBeenCalled();
  });

  it('tolerates a corrupt budgetSettings blob', async () => {
    tx.aISystemSettings.findFirst.mockResolvedValue({ id: 'settings-1', budgetSettings: '{nope' });

    await expect(makeService(tx).backfill()).resolves.toBeUndefined();
    expect(tx.organization.updateMany).not.toHaveBeenCalled();
  });
});

describe('BackfillService — legacy double-encoded File.metadata', () => {
  const makeFileTx = (rows: Array<{ id: string; metadata: unknown }>) => ({
    $queryRaw: vi.fn().mockResolvedValue(rows),
    file: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
  });

  const runStep = (tx: ReturnType<typeof makeFileTx>) =>
    (new BackfillService({} as never) as any).backfillFileMetadataJson(tx);

  it('rewrites the string value to an object only while the column still holds it', async () => {
    const tx = makeFileTx([
      { id: 'file-1', metadata: '{"mimeType":"image/png"}' },
    ]);

    await runStep(tx);

    // Compare-and-set on the value we read: a concurrent metadata save makes
    // the predicate miss, so the newer object is kept.
    expect(tx.file.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'file-1',
        metadata: { equals: '{"mimeType":"image/png"}' },
      },
      data: { metadata: { mimeType: 'image/png' } },
    });
  });

  it('skips a row that changed between the read and the write', async () => {
    const tx = makeFileTx([
      { id: 'file-1', metadata: '{"mimeType":"image/png"}' },
    ]);
    tx.file.updateMany.mockResolvedValue({ count: 0 });

    await expect(runStep(tx)).resolves.toBeUndefined();

    // The update is still issued with the compare-and-set predicate; a count of
    // 0 means the row changed and the newer value is kept.
    expect(tx.file.updateMany).toHaveBeenCalledTimes(1);
  });

  it('leaves unparseable legacy metadata untouched', async () => {
    const tx = makeFileTx([{ id: 'file-1', metadata: 'not-json' }]);

    await runStep(tx);

    expect(tx.file.updateMany).not.toHaveBeenCalled();
  });
});

describe('BackfillService — Pinterest pin click rate percent migration', () => {
  const cutoff = new Date('2026-12-12T12:00:00Z');
  const later = new Date('2026-12-19T12:00:00Z');
  const cutoffKey = 'backfill:Pinterest pin click rate percent:cutoff';
  const markerKey = 'backfill:Pinterest pin click rate percent';

  const makeLedger = (applied = false) => ({
    wasApplied: vi.fn().mockResolvedValue(applied),
    markApplied: vi.fn().mockResolvedValue(undefined),
  });

  const runBackfill = (
    tx: Tx,
    ledger = makeLedger(),
    options: { recordedCutoff?: Date | null } = {},
  ) => {
    const recordedCutoff =
      options.recordedCutoff === undefined ? cutoff : options.recordedCutoff;
    const db = {
      ...makeTx(),
      migrationLedger: {
        create: vi.fn().mockResolvedValue({}),
        createMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUnique: vi.fn().mockResolvedValue(
          recordedCutoff ? { appliedAt: recordedCutoff } : null,
        ),
      },
      $transaction: vi.fn(async (fn: (t: Tx) => Promise<void>) => fn(tx)),
      $queryRaw: vi.fn().mockResolvedValue([{ now: later }]),
    };
    return {
      db,
      run: () =>
        new BackfillService(db as never, ledger as never).backfill(),
    };
  };

  const sqlOf = (arg: unknown) => {
    const q = arg as { sql?: string; strings?: string[] };
    return q.sql ?? (q.strings ? q.strings.join('?') : '');
  };
  const valuesOf = (arg: unknown) => (arg as { values?: unknown[] }).values ?? [];

  it('converts all four tables with set-based updates using the cutoff', async () => {
    const tx = makeTx();
    const { db, run } = runBackfill(tx);

    await run();

    expect(db.migrationLedger.createMany).toHaveBeenCalledWith({
      data: [{ key: cutoffKey }],
      skipDuplicates: true,
    });
    expect(tx.$executeRaw).toHaveBeenCalledTimes(4);
    const calls = tx.$executeRaw.mock.calls.map(([sql]) => ({
      sql: sqlOf(sql),
      values: valuesOf(sql),
    }));
    expect(calls.map((call) => call.sql)).toEqual([
      expect.stringContaining('UPDATE "AnalyticsSnapshot"'),
      expect.stringContaining('UPDATE "PostAnalyticsSnapshot"'),
      expect.stringContaining('UPDATE "AnalyticsAnomaly"'),
      expect.stringContaining('UPDATE "AnalyticsAlertRule"'),
    ]);
    for (const call of calls) {
      expect(call.values).toEqual([cutoff]);
    }
    expect(calls[0].sql).toContain('"value" = "value" * 100');
    expect(calls[2].sql).toContain('"baseline" = "baseline" * 100');
    expect(calls[3].sql).toContain(
      `"comparator" IN ('gte', 'lte')`,
    );
    expect(calls[3].sql).toContain('"updatedAt" <');
  });

  it('records the cutoff before earlier boot steps run and uses it for the conversion', async () => {
    const tx = makeTx();
    const { db, run } = runBackfill(tx);

    await run();

    expect(db.migrationLedger.createMany).toHaveBeenCalledTimes(1);
    expect(db.migrationLedger.createMany.mock.invocationCallOrder[0]).toBeLessThan(
      tx.appRole.findMany.mock.invocationCallOrder[0],
    );
    expect(db.migrationLedger.findUnique.mock.invocationCallOrder[0]).toBeLessThan(
      tx.appRole.findMany.mock.invocationCallOrder[0],
    );
    for (const [sql] of tx.$executeRaw.mock.calls) {
      expect(valuesOf(sql)).toEqual([cutoff]);
    }
  });

  it('uses the first-attempt cutoff row instead of a later now() so v2 rows are not rescaled', async () => {
    const tx = makeTx();
    const { db, run } = runBackfill(tx, makeLedger(), {
      recordedCutoff: cutoff,
    });

    await run();

    // A later boot must not pick a fresh cutoff from the database clock.
    expect(
      tx.$queryRaw.mock.calls.some(([sql]) => sqlOf(sql).includes('SELECT now()')),
    ).toBe(false);
    for (const [sql] of tx.$executeRaw.mock.calls) {
      expect(valuesOf(sql)).toEqual([cutoff]);
      expect(valuesOf(sql)).not.toContain(later);
    }
    // The recorded cutoff row already existed: skipDuplicates keeps it.
    expect(db.migrationLedger.createMany).toHaveBeenCalledWith({
      data: [{ key: cutoffKey }],
      skipDuplicates: true,
    });
  });

  it('writes the ledger marker in the same transaction so a second run is a no-op', async () => {
    const tx = makeTx();
    const ledger = makeLedger();
    const { run } = runBackfill(tx, ledger);

    await run();

    expect(tx.migrationLedger.create).toHaveBeenCalledWith({
      data: { key: markerKey },
    });
    expect(ledger.markApplied).not.toHaveBeenCalledWith(markerKey);

    tx.$executeRaw.mockClear();
    ledger.wasApplied.mockResolvedValue(true);
    await run();
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  it('skips the conversion when the cutoff row cannot be persisted', async () => {
    const tx = makeTx();
    const { db, run } = runBackfill(tx, makeLedger(), {
      recordedCutoff: null,
    });

    await run();

    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(tx.migrationLedger.create).not.toHaveBeenCalled();
  });
});

describe('BackfillService — template store cleanup errors', () => {
  let tx: Tx;

  beforeEach(() => {
    tx = makeTx();
  });

  it('selects only failed submissions whose preserved message proves handler_unavailable', async () => {
    await makeService(tx).backfill();

    expect(tx.templateStoreSubmission.findMany).toHaveBeenCalledWith({
      where: {
        status: 'failed',
        errorMessage: { startsWith: 'The submission never started processing.' },
        OR: [{ errorCode: 'cleanup_pending' }, { errorCode: null }],
      },
      select: { id: true, errorCode: true, cleanupErrorCode: true },
    });
  });

  it('seeds cleanupErrorCode on a submission still waiting for cleanup', async () => {
    tx.templateStoreSubmission.findMany.mockResolvedValue([
      { id: 'sub-1', errorCode: 'cleanup_pending', cleanupErrorCode: null },
    ]);

    await makeService(tx).backfill();

    expect(tx.templateStoreSubmission.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.templateStoreSubmission.updateMany).toHaveBeenCalledWith({
      where: { id: 'sub-1', errorCode: 'cleanup_pending', cleanupErrorCode: null },
      data: { cleanupErrorCode: 'handler_unavailable' },
    });
  });

  it('restores handler_unavailable on a row already settled with no error code', async () => {
    tx.templateStoreSubmission.findMany.mockResolvedValue([
      { id: 'sub-2', errorCode: null, cleanupErrorCode: null },
    ]);

    await makeService(tx).backfill();

    expect(tx.templateStoreSubmission.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.templateStoreSubmission.updateMany).toHaveBeenCalledWith({
      where: { id: 'sub-2', errorCode: null },
      data: { errorCode: 'handler_unavailable' },
    });
  });

  it('leaves a cleanup-pending row alone once it already carries a preserved code', async () => {
    tx.templateStoreSubmission.findMany.mockResolvedValue([
      { id: 'sub-3', errorCode: 'cleanup_pending', cleanupErrorCode: 'handler_unavailable' },
    ]);

    await makeService(tx).backfill();

    expect(tx.templateStoreSubmission.updateMany).not.toHaveBeenCalled();
  });

  it('does nothing when no row matches the preserved handler failure', async () => {
    await makeService(tx).backfill();

    expect(tx.templateStoreSubmission.updateMany).not.toHaveBeenCalled();
  });
});

describe('BackfillService — digest rows for placeholder recipients (KAN-2791)', () => {
  it('deletes queued and staged rows only for placeholder login addresses and is ledger-gated', async () => {
    const tx = makeTx();
    tx.user.findMany
      .mockResolvedValueOnce([
        { id: 'u-1', email: 'jane@acme.com' },
        { id: 'u-2', email: 'wallet_abc' },
        { id: 'u-3', email: 'farcaster_1' },
        { id: 'u-4', email: 'fb_1@facebook.login.postmill.local' },
      ])
      .mockResolvedValueOnce([]);
    tx.notificationDigestQueue.deleteMany.mockResolvedValue({ count: 2 });
    tx.notificationDigestDelivery.deleteMany.mockResolvedValue({ count: 1 });
    const ledger = {
      wasApplied: vi.fn().mockResolvedValue(false),
      markApplied: vi.fn().mockResolvedValue(undefined),
    };

    await makeService(tx, ledger).backfill();

    expect(tx.notificationDigestQueue.deleteMany).toHaveBeenCalledWith({
      where: { userId: { in: ['u-2', 'u-3', 'u-4'] } },
    });
    expect(tx.notificationDigestDelivery.deleteMany).toHaveBeenCalledWith({
      where: { userId: { in: ['u-2', 'u-3', 'u-4'] } },
    });
    expect(ledger.markApplied).toHaveBeenCalledWith(
      'backfill:digest rows for placeholder recipients',
    );
  });

  it('does not rescan once the cleanup marker is applied', async () => {
    const tx = makeTx();
    const ledger = {
      wasApplied: vi.fn(async (key: string) =>
        key === 'backfill:digest rows for placeholder recipients'
      ),
      markApplied: vi.fn().mockResolvedValue(undefined),
    };

    await makeService(tx, ledger).backfill();

    expect(tx.user.findMany).not.toHaveBeenCalled();
    expect(tx.notificationDigestQueue.deleteMany).not.toHaveBeenCalled();
    expect(ledger.markApplied).not.toHaveBeenCalledWith(
      'backfill:digest rows for placeholder recipients',
    );
  });
});

describe('BackfillService — alert rules for deleted channels', () => {
  it('deletes only rules whose channel is soft-deleted and is ledger-gated', async () => {
    const tx = makeTx();
    tx.analyticsAlertRule.deleteMany.mockResolvedValue({ count: 1 });
    const ledger = {
      wasApplied: vi.fn().mockResolvedValue(false),
      markApplied: vi.fn().mockResolvedValue(undefined),
    };
    const prisma = {
      $transaction: vi.fn(async (fn: (t: Tx) => Promise<void>) => fn(tx)),
    };

    await new BackfillService(prisma as never, ledger as never).backfill();

    expect(tx.analyticsAlertRule.deleteMany).toHaveBeenCalledWith({
      where: { integration: { is: { deletedAt: { not: null } } } },
    });
    expect(ledger.markApplied).toHaveBeenCalledWith(
      'backfill:alert rules for deleted channels',
    );
  });
});

describe('BackfillService — legacy secret re-encryption (v1.0.0 guard)', () => {
  // Real crypto on both sides: the fixture encrypts with the legacy CBC scheme
  // (EVP_BytesToKey md5/no-salt derivation, mirroring legacy-cbc.crypto.ts),
  // the step rewrites with the real AuthService.fixedEncryption (v2: GCM).
  const JWT_SECRET = 'test-jwt-secret-for-legacy-reencryption';

  function encryptLegacyCbc(plaintext: string): string {
    const pass = Buffer.from(JWT_SECRET, 'utf8');
    const blocks: Buffer[] = [];
    let prev = Buffer.alloc(0);
    let derived = 0;
    while (derived < 48) {
      const hash = crypto.createHash('md5');
      hash.update(prev);
      hash.update(pass);
      prev = hash.digest();
      blocks.push(prev);
      derived += prev.length;
    }
    const material = Buffer.concat(blocks);
    const cipher = crypto.createCipheriv(
      'aes-256-cbc',
      material.subarray(0, 32),
      material.subarray(32, 48),
    );
    return Buffer.concat([
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
    ]).toString('hex');
  }

  const makeDelegate = (rows: Array<{ id: string; [k: string]: unknown }>) => ({
    // Respect the id cursor so the loop's next page is empty; each model is
    // queried once per target column, so do not consume the rows with once().
    findMany: vi.fn(async (args: { where?: { AND?: any[] } }) => {
      const cursor = args.where?.AND?.find((clause) => clause.id?.gt)?.id.gt;
      return cursor ? rows.filter((row) => row.id > cursor) : rows;
    }),
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
  });

  // A db carrying every delegate the step touches (all empty), overridable per test.
  const makeReencryptDb = (
    overrides: Record<string, ReturnType<typeof makeDelegate>> = {},
  ) => ({
    integration: makeDelegate([]),
    orgProviderConfiguration: makeDelegate([]),
    aIOrgProviderConfig: makeDelegate([]),
    aISystemSettings: makeDelegate([]),
    storageProviderConfig: makeDelegate([]),
    orgShortLinkConfig: makeDelegate([]),
    mediaProviderConfig: makeDelegate([]),
    contentPackConfig: makeDelegate([]),
    orgVpnConfig: makeDelegate([]),
    authProviderConfig: makeDelegate([]),
    ...overrides,
  });

  beforeEach(() => {
    process.env.JWT_SECRET = JWT_SECRET;
    delete process.env.ENCRYPTION_KEY;
  });

  const runStep = (db: Record<string, unknown>) => {
    const service = new BackfillService({} as never);
    return (service as any).reencryptLegacySecrets(db);
  };

  it('scans only non-v2:, non-empty values (v2: rows are filtered out in the query)', async () => {
    const delegate = makeDelegate([]);
    const db = { integration: delegate };
    // Only the models present on the db are exercised here; call the column
    // helper directly to assert the filter shape for one column.
    const service = new BackfillService({} as never);
    await (service as any)._reencryptColumn(db, 'integration', 'token', true);

    const where = delegate.findMany.mock.calls[0][0].where;
    expect(where.AND).toEqual([
      { token: { not: '' } },
      { NOT: { token: { startsWith: 'v2:' } } },
    ]);
    expect(delegate.updateMany).not.toHaveBeenCalled();
  });

  it('pages rows and never opens an interactive transaction', async () => {
    const delegate = makeDelegate([
      { id: 'int-paged', token: encryptLegacyCbc('paged') },
    ]);
    const transactions = vi.fn();
    const db = { integration: delegate, $transaction: transactions };

    await (new BackfillService({} as never) as any)._reencryptColumn(
      db,
      'integration',
      'token',
      true,
    );

    expect(transactions).not.toHaveBeenCalled();
    expect(delegate.updateMany).toHaveBeenCalledTimes(1);
    // First page has the row, second page is empty.
    expect(delegate.findMany).toHaveBeenCalledTimes(2);
  });

  it('rewrites a legacy CBC ciphertext to v2: GCM', async () => {
    const ciphertext = encryptLegacyCbc('secret-token');
    const delegate = makeDelegate([{ id: 'int-1', token: ciphertext }]);
    await runStep(makeReencryptDb({ integration: delegate }));

    expect(delegate.updateMany).toHaveBeenCalledTimes(1);
    const update = delegate.updateMany.mock.calls[0][0];
    expect(update.where).toEqual({ id: 'int-1', token: ciphertext });
    expect(update.data.token.startsWith('v2:')).toBe(true);
    expect(AuthService.fixedDecryption(update.data.token)).toBe('secret-token');
  });

  it('continues re-encrypting later rows when a selected row vanishes before the write', async () => {
    const first = encryptLegacyCbc('first-secret');
    const second = encryptLegacyCbc('second-secret');
    const delegate = makeDelegate([
      { id: 'int-1', token: first },
      { id: 'int-2', token: second },
    ]);
    delegate.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });

    await expect(
      runStep(makeReencryptDb({ integration: delegate })),
    ).resolves.toBeUndefined();

    expect(delegate.updateMany).toHaveBeenCalledTimes(2);
    expect(delegate.updateMany).toHaveBeenNthCalledWith(2, {
      where: { id: 'int-2', token: second },
      data: { token: expect.stringMatching(/^v2:/) },
    });
  });

  it('treats an undecryptable Integration.token as legacy plaintext and encrypts it as-is', async () => {
    const delegate = makeDelegate([{ id: 'int-2', token: 'plain-raw-token' }]);
    await runStep(makeReencryptDb({ integration: delegate }));

    expect(delegate.updateMany).toHaveBeenCalledTimes(1);
    const update = delegate.updateMany.mock.calls[0][0];
    expect(AuthService.fixedDecryption(update.data.token)).toBe('plain-raw-token');
  });

  it('treats an undecryptable additionalConfig blob as legacy plaintext JSON', async () => {
    const blob = JSON.stringify({ botToken: 'discord-bot-token' });
    const delegate = makeDelegate([{ id: 'cfg-1', additionalConfig: blob }]);
    await runStep(makeReencryptDb({ orgProviderConfiguration: delegate }));

    expect(delegate.updateMany).toHaveBeenCalledTimes(1);
    const update = delegate.updateMany.mock.calls[0][0];
    expect(AuthService.fixedDecryption(update.data.additionalConfig)).toBe(blob);
  });

  it('leaves undecryptable values untouched on columns without a plaintext fallback', async () => {
    const delegate = makeDelegate([
      { id: 'spc-1', credentials: 'not-cbc-not-plaintext!!' },
    ]);
    await runStep(makeReencryptDb({ storageProviderConfig: delegate }));

    expect(delegate.updateMany).not.toHaveBeenCalled();
  });

  it('does not treat plaintext UsedCodes.code as an encrypted secret', async () => {
    // Lifetime redemption stores the decrypted plaintext code (operations guide:
    // "the plaintext is recorded in UsedCodes"). Scanning it here warned on every
    // redeemed code and could rewrite a CBC-looking code to an unrecognisable v2:.
    const delegate = makeDelegate([{ id: 'code-1', code: 'seed:0' }]);
    await runStep(makeReencryptDb({ usedCodes: delegate }));

    expect(delegate.findMany).not.toHaveBeenCalled();
    expect(delegate.updateMany).not.toHaveBeenCalled();
  });

  it('re-encrypts a pre-v1 CBC Skool cookie row instead of flagging it (step order)', async () => {
    const cookiesJson = JSON.stringify({
      client_id: 'client-1',
      auth_token: 'cookie-secret',
    });
    const row: Record<string, unknown> = {
      id: 'int-cbc',
      token: 'v2:already-encrypted-token',
      refreshToken: '',
      providerIdentifier: 'skool',
      customInstanceDetails: encryptLegacyCbc(cookiesJson),
      refreshNeeded: false,
    };
    // Stateful delegate: the legacy step scans one column at a time
    // (where.AND[1].NOT names it), and both steps write through update/updateMany.
    const integration = {
      findMany: vi.fn(async (args: any) => {
        const column = Object.keys(args.where.AND[1].NOT)[0];
        const value = row[column];
        // Return the shape the Skool step selects, including providerIdentifier:
        // without it the step treats every row as non-Skool and silently skips
        // it, so this spec would pass even with the wrong step order.
        return typeof value === 'string' && value && !value.startsWith('v2:')
          ? [
              {
                id: row.id,
                providerIdentifier: row.providerIdentifier,
                [column]: value,
              },
            ]
          : [];
      }),
      update: vi.fn(async (args: any) => {
        Object.assign(row, args.data);
        return {};
      }),
      updateMany: vi.fn(async (args: any) => {
        const matches = Object.entries(args.where).every(
          ([key, value]) => row[key] === value,
        );
        if (matches) Object.assign(row, args.data);
        return { count: matches ? 1 : 0 };
      }),
    };
    const tx = { ...makeTx(), integration };
    const prisma = {
      ...tx,
      integration,
      $transaction: vi.fn(async (fn: (t: Tx) => Promise<void>) => fn(tx)),
    };

    await new BackfillService(prisma as never).backfill();

    // The CBC row is not a signed JWT: if the Skool reconciliation ran first it
    // would flag it. It must be re-encrypted by the legacy step and left clean.
    expect(row.refreshNeeded).toBe(false);
    expect(String(row.customInstanceDetails).startsWith('v2:')).toBe(true);
    expect(AuthService.fixedDecryption(row.customInstanceDetails as string)).toBe(
      cookiesJson,
    );
  });

  it('is ledger-gated under the "backfill:legacy secret re-encryption" key', async () => {
    const tx = makeTx();
    const prisma = {
      ...tx,
      $transaction: vi.fn(async (fn: (t: Tx) => Promise<void>) => fn(tx)),
      // The provenance step reads its own delegates outside $transaction.
      storageProviderConfig: { findMany: vi.fn().mockResolvedValue([]) },
      file: { findMany: vi.fn().mockResolvedValue([]), update: vi.fn() },
    };
    const ledger = {
      wasApplied: vi.fn().mockResolvedValue(false),
      markApplied: vi.fn().mockResolvedValue(undefined),
    };
    await new BackfillService(prisma as never, ledger as never).backfill();
    expect(ledger.markApplied).toHaveBeenCalledWith(
      'backfill:legacy secret re-encryption',
    );
  });
});

describe('BackfillService — skool legacy cookie rows', () => {
  const JWT_SECRET = 'test-jwt-secret-for-skool-cookie-repair';
  const previousSecret = process.env.JWT_SECRET;

  beforeEach(() => {
    process.env.JWT_SECRET = JWT_SECRET;
  });

  afterEach(() => {
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  });

  const runStep = (rows: Array<Record<string, unknown>>) => {
    const integration = {
      findMany: vi.fn().mockResolvedValue(rows),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    };
    const tx = { integration };
    const service = new BackfillService({} as never);
    return (service as any).repairLegacySkoolCookieRows(tx).then(() => integration);
  };

  it('re-encrypts a signed cookie JWT written by the old refresh', async () => {
    const legacy = AuthService.signJWT({
      client_id: 'client-1',
      auth_token: 'cookie-secret',
    });
    const integration = await runStep([
      {
        id: 'int-1',
        providerIdentifier: 'skool',
        customInstanceDetails: legacy,
      },
    ]);

    expect(integration.updateMany).toHaveBeenCalledTimes(1);
    const update = integration.updateMany.mock.calls[0][0];
    // Compare-and-set on the value that was scanned, so a concurrent extension
    // refresh (fresh `v2:` cookie) is never clobbered.
    expect(update.where).toEqual({ id: 'int-1', customInstanceDetails: legacy });
    expect(update.data.customInstanceDetails.startsWith('v2:')).toBe(true);
    expect(
      JSON.parse(AuthService.fixedDecryption(update.data.customInstanceDetails))
    ).toEqual({ client_id: 'client-1', auth_token: 'cookie-secret' });
    expect(update.data.refreshNeeded).toBeUndefined();
  });

  it('flags a Skool row that cannot be recovered and keeps its value', async () => {
    const integration = await runStep([
      {
        id: 'int-2',
        providerIdentifier: 'skool',
        customInstanceDetails: 'not-a-signed-cookie-jwt',
      },
    ]);

    expect(integration.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'int-2',
        customInstanceDetails: 'not-a-signed-cookie-jwt',
      },
      data: { refreshNeeded: true },
    });
  });

  it('leaves an unrecoverable non-Skool value untouched', async () => {
    const integration = await runStep([
      {
        id: 'int-3',
        providerIdentifier: 'mastodon',
        customInstanceDetails: 'legacy-value-for-another-provider',
      },
    ]);

    expect(integration.updateMany).not.toHaveBeenCalled();
  });

  it('is a no-op when every row is already v2: (query filters them out)', async () => {
    const integration = await runStep([]);
    expect(integration.updateMany).not.toHaveBeenCalled();
  });
});

describe('BackfillService — account fingerprint repair', () => {
  let tx: Tx;

  beforeEach(() => {
    tx = makeTx();
  });

  it('replaces a stale storage fingerprint with the live value', async () => {
    tx.storageProviderConfig.findMany.mockResolvedValue([
      {
        id: 'spc-1',
        organizationId: 'org-1',
        type: 'S3',
        credentials: encryptCredentials({ accessKeyId: 'AKIA-live' }),
        accountFingerprint: 'deadbeefdeadbeef',
      },
    ]);

    const service = makeService(tx);
    await (service as any).repairAccountFingerprints(tx);

    expect(tx.storageProviderConfig.updateMany).toHaveBeenCalledWith({
      where: { id: 'spc-1', accountFingerprint: 'deadbeefdeadbeef' },
      data: { accountFingerprint: accountFingerprint('S3', 'AKIA-live') },
    });
  });

  it('replaces a stale short-link fingerprint with the live value', async () => {
    tx.orgShortLinkConfig.findMany.mockResolvedValue([
      {
        id: 'sl-1',
        organizationId: 'org-1',
        identifier: 'slug',
        version: 'v1',
        customDomain: 'go.example.com',
        credentials: encryptCredentials({ token: 'abc', secret: 'def' }),
        accountFingerprint: 'deadbeefdeadbeef',
      },
    ]);

    const service = makeService(tx);
    await (service as any).repairAccountFingerprints(tx);

    expect(tx.orgShortLinkConfig.updateMany).toHaveBeenCalledWith({
      where: { id: 'sl-1', accountFingerprint: 'deadbeefdeadbeef' },
      data: {
        accountFingerprint: accountFingerprint(
          'slug',
          'go.example.com',
          'secret=def&token=abc',
        ),
      },
    });
  });

  it('leaves a fingerprint that already matches the live value', async () => {
    tx.storageProviderConfig.findMany.mockResolvedValue([
      {
        id: 'spc-1',
        organizationId: 'org-1',
        type: 'S3',
        credentials: encryptCredentials({ accessKeyId: 'AKIA-live' }),
        accountFingerprint: accountFingerprint('S3', 'AKIA-live'),
      },
    ]);

    const service = makeService(tx);
    await (service as any).repairAccountFingerprints(tx);

    expect(tx.storageProviderConfig.updateMany).not.toHaveBeenCalled();
  });

  it('skips a row whose recomputed fingerprint would collide with another row', async () => {
    tx.storageProviderConfig.findMany.mockResolvedValue([
      {
        id: 'spc-1',
        organizationId: 'org-1',
        type: 'S3',
        credentials: encryptCredentials({ accessKeyId: 'AKIA-live' }),
        accountFingerprint: 'deadbeefdeadbeef',
      },
    ]);
    tx.storageProviderConfig.findFirst.mockResolvedValue({ id: 'spc-duplicate' });

    const service = makeService(tx);
    await (service as any).repairAccountFingerprints(tx);

    expect(tx.storageProviderConfig.updateMany).not.toHaveBeenCalled();
  });

  it('leaves rows it cannot decrypt untouched', async () => {
    tx.storageProviderConfig.findMany.mockResolvedValue([
      {
        id: 'spc-1',
        organizationId: 'org-1',
        type: 'S3',
        credentials: 'not-encrypted',
        accountFingerprint: 'deadbeefdeadbeef',
      },
    ]);

    const service = makeService(tx);
    await (service as any).repairAccountFingerprints(tx);

    expect(tx.storageProviderConfig.updateMany).not.toHaveBeenCalled();
  });
});

describe('BackfillService — AI/media default models', () => {
  let tx: Tx;
  const mockSeedUnset = vi.fn();
  const mockWasApplied = vi.fn().mockResolvedValue(false);
  const mockMarkApplied = vi.fn().mockResolvedValue(undefined);

  beforeEach(() => {
    tx = makeTx();
    mockSeedUnset.mockReset();
    mockWasApplied.mockReset().mockResolvedValue(false);
    mockMarkApplied.mockReset().mockResolvedValue(undefined);
  });

  function makeServiceWithSeed() {
    const prisma = {
      ...tx,
      organization: {
        ...tx.organization,
        findMany: vi.fn().mockResolvedValue([
          { id: 'org-1' },
          { id: 'org-2' },
        ]),
      },
      $transaction: vi.fn(async (fn: (tx: Tx) => Promise<void>) => fn(tx)),
      // The provenance step reads its own delegates outside $transaction.
      storageProviderConfig: { findMany: vi.fn().mockResolvedValue([]) },
      file: { findMany: vi.fn().mockResolvedValue([]), update: vi.fn() },
    };
    const ledger = {
      wasApplied: mockWasApplied,
      markApplied: mockMarkApplied,
    };
    const seedService = {
      seedUnset: mockSeedUnset,
      seedAllOrgs: vi.fn(),
    };
    return new BackfillService(prisma as never, ledger as never, seedService as never);
  }

  it('calls seedUnset for every org with an enabled provider', async () => {
    await makeServiceWithSeed().backfill();

    expect(mockSeedUnset).toHaveBeenCalledTimes(2);
    expect(mockSeedUnset).toHaveBeenCalledWith('org-1');
    expect(mockSeedUnset).toHaveBeenCalledWith('org-2');
  });

  it('is idempotent via the migration ledger', async () => {
    mockWasApplied.mockResolvedValue(true);

    await makeServiceWithSeed().backfill();

    expect(mockSeedUnset).not.toHaveBeenCalled();
  });

  it('seeds organizations outside any interactive transaction', async () => {
    let inTransaction = false;
    const prisma = {
      ...tx,
      organization: {
        ...tx.organization,
        findMany: vi.fn().mockResolvedValue([{ id: 'org-1' }]),
      },
      $transaction: vi.fn(async (fn: (tx: Tx) => Promise<void>) => {
        inTransaction = true;
        try {
          return await fn(tx);
        } finally {
          inTransaction = false;
        }
      }),
    };
    // Record instead of asserting here: backfillDefaultModels catches and
    // logs a per-org error, so a failed expect inside seedUnset is swallowed.
    const seededInTransaction: boolean[] = [];
    mockSeedUnset.mockImplementation(async () => {
      seededInTransaction.push(inTransaction);
    });
    const ledger = {
      wasApplied: mockWasApplied,
      markApplied: mockMarkApplied,
    };
    const seedService = {
      seedUnset: mockSeedUnset,
      seedAllOrgs: vi.fn(),
    };

    await new BackfillService(
      prisma as never,
      ledger as never,
      seedService as never,
    ).backfill();

    expect(mockSeedUnset).toHaveBeenCalledWith('org-1');
    expect(seededInTransaction).toEqual([false]);
    expect(mockMarkApplied).toHaveBeenCalledWith(
      'backfill:AI/media default models',
    );
  });

  it('marks the step applied after success', async () => {
    await makeServiceWithSeed().backfill();

    expect(mockMarkApplied).toHaveBeenCalledWith('backfill:AI/media default models');
  });

  it('does not mark the step applied when an org fails, so the next boot retries it', async () => {
    mockSeedUnset.mockImplementation((orgId: string) =>
      orgId === 'org-1'
        ? Promise.reject(new Error('transient db error'))
        : Promise.resolve(),
    );

    await makeServiceWithSeed().backfill();

    // The remaining orgs are still attempted — one failure must not abort the sweep.
    expect(mockSeedUnset).toHaveBeenCalledTimes(2);
    expect(mockSeedUnset).toHaveBeenCalledWith('org-2');
    // Not marked applied: the failed org must be retried on a later boot.
    expect(mockMarkApplied).not.toHaveBeenCalledWith(
      'backfill:AI/media default models',
    );
  });

  it('retries the step on the next boot and marks it applied once every org succeeds', async () => {
    mockSeedUnset
      .mockRejectedValueOnce(new Error('transient db error'))
      .mockResolvedValue(undefined);
    const service = makeServiceWithSeed();

    await service.backfill();
    expect(mockMarkApplied).not.toHaveBeenCalledWith(
      'backfill:AI/media default models',
    );

    await service.backfill();

    expect(mockSeedUnset).toHaveBeenCalledTimes(4);
    expect(mockSeedUnset).toHaveBeenNthCalledWith(3, 'org-1');
    expect(mockMarkApplied).toHaveBeenCalledWith(
      'backfill:AI/media default models',
    );
  });
});

describe('BackfillService — zero-size file backfill outside transactions', () => {
  const makeFileDelegate = (
    rows: Array<{ id: string; path: string; metadata?: unknown }>,
    fresh: { metadata: unknown } | null = {
      metadata: { mimeType: 'application/octet-stream' },
    },
  ) => ({
    // One page only: the loop stops when the delegate returns an empty page.
    findMany: vi.fn().mockResolvedValueOnce(rows).mockResolvedValue([]),
    // Re-read immediately before the write so metadata saved during the slow
    // per-row work is merged instead of overwritten.
    findFirst: vi.fn().mockResolvedValue(fresh),
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
  });

  beforeEach(() => {
    vi.mocked(safeFetch).mockReset();
  });

  it('resolves a local file size before writing and never opens an interactive transaction', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kan827-'));
    try {
      const path = join(dir, 'f.bin');
      await writeFile(path, Buffer.alloc(7));
      const file = makeFileDelegate([{ id: 'file-1', path }]);
      const transactions = vi.fn();
      const db = { file, $transaction: transactions };

      await (new BackfillService({} as never) as any).backfillFileSize(db);

      expect(transactions).not.toHaveBeenCalled();
      expect(file.findFirst).toHaveBeenCalledWith({
        where: { id: 'file-1', fileSize: 0, deletedAt: null },
        select: { metadata: true },
      });
      expect(file.updateMany).toHaveBeenCalledTimes(1);
      expect(file.updateMany).toHaveBeenCalledWith({
        where: { id: 'file-1', fileSize: 0, deletedAt: null },
        data: {
          fileSize: 7,
          metadata: { mimeType: 'application/octet-stream', fileSize: 7 },
        },
      });
      // One page of rows, then the empty page that ends the loop.
      expect(file.findMany).toHaveBeenCalledTimes(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('merges the size into metadata re-read just before the write', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kan827-'));
    try {
      const path = join(dir, 'f.bin');
      await writeFile(path, Buffer.alloc(7));
      const file = makeFileDelegate(
        [
          {
            id: 'file-1',
            path,
            // Stale page metadata: the write must not reuse it.
            metadata: { mimeType: 'stale/type' },
          },
        ],
        { metadata: { mimeType: 'fresh/type', width: 12 } },
      );
      const db = { file, $transaction: vi.fn() };

      await (new BackfillService({} as never) as any).backfillFileSize(db);

      expect(file.updateMany).toHaveBeenCalledWith({
        where: { id: 'file-1', fileSize: 0, deletedAt: null },
        data: {
          fileSize: 7,
          metadata: { mimeType: 'fresh/type', width: 12, fileSize: 7 },
        },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not write when the row is no longer a zero-size live file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kan827-'));
    try {
      const path = join(dir, 'f.bin');
      await writeFile(path, Buffer.alloc(7));
      const file = makeFileDelegate([{ id: 'file-1', path }], null);
      const db = { file, $transaction: vi.fn() };

      await (new BackfillService({} as never) as any).backfillFileSize(db);

      expect(file.findFirst).toHaveBeenCalledTimes(1);
      expect(file.updateMany).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('continues to later zero-size files when a row vanishes at write time', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kan824-'));
    try {
      const p1 = join(dir, 'one.bin');
      const p2 = join(dir, 'two.bin');
      await writeFile(p1, Buffer.alloc(7));
      await writeFile(p2, Buffer.alloc(9));
      const file = {
        findMany: vi
          .fn()
          .mockResolvedValueOnce([
            { id: 'file-1', path: p1 },
            { id: 'file-2', path: p2 },
          ])
          .mockResolvedValue([]),
        findFirst: vi.fn().mockResolvedValue({ metadata: {} }),
        updateMany: vi
          .fn()
          .mockResolvedValueOnce({ count: 0 })
          .mockResolvedValueOnce({ count: 1 }),
      };
      const db = { file, $transaction: vi.fn() };

      await expect(
        (new BackfillService({} as never) as any).backfillFileSize(db),
      ).resolves.toBeUndefined();

      expect(file.updateMany).toHaveBeenCalledTimes(2);
      expect(file.updateMany).toHaveBeenNthCalledWith(2, {
        where: { id: 'file-2', fileSize: 0, deletedAt: null },
        data: { fileSize: 9, metadata: { fileSize: 9 } },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('ignores the content-length of a non-2xx HEAD response', async () => {
    vi.mocked(safeFetch).mockResolvedValueOnce(
      new Response(null, {
        status: 404,
        headers: { 'content-length': '243' },
      }),
    );
    const file = makeFileDelegate([
      { id: 'file-1', path: 'https://example.com/missing.bin' },
    ]);
    const db = { file, $transaction: vi.fn() };

    await (new BackfillService({} as never) as any).backfillFileSize(db);

    expect(safeFetch).toHaveBeenCalledWith('https://example.com/missing.bin', {
      method: 'HEAD',
    });
    expect(file.findFirst).not.toHaveBeenCalled();
    expect(file.updateMany).not.toHaveBeenCalled();
  });

  it('wires the slow one-time steps to the client, outside $transaction', async () => {
    const tx = makeTx();
    const clientFile = {
      findMany: vi.fn().mockResolvedValue([]),
      findFirst: vi.fn(),
      updateMany: vi.fn(),
    };
    const clientIntegration = {
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn(),
    };
    const prisma = {
      ...tx,
      file: clientFile,
      integration: clientIntegration,
      $transaction: vi.fn(async (fn: (t: Tx) => Promise<void>) => fn(tx)),
    };
    const ledger = {
      wasApplied: vi.fn().mockResolvedValue(false),
      markApplied: vi.fn().mockResolvedValue(undefined),
    };

    await new BackfillService(prisma as never, ledger as never).backfill();

    expect(clientFile.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ fileSize: 0, deletedAt: null }),
      }),
    );
    // Other one-time steps still read `tx.file` (e.g. agent design previews);
    // the zero-size file-size scan must read the client delegate instead.
    expect(tx.file.findMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ fileSize: 0 }),
      }),
    );
    expect(clientIntegration.findMany).toHaveBeenCalled();
    // Only the Skool reconciliation uses the transaction delegate; all legacy
    // secret scans still use the client outside the transaction.
    expect(tx.integration.findMany).toHaveBeenCalledTimes(1);
    expect(tx.integration.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({ providerIdentifier: true }),
      }),
    );
    expect(ledger.markApplied).toHaveBeenCalledWith(
      'backfill:file size zero rows',
    );
  });

  it('completes and marks a slow step applied without a transaction', async () => {
    vi.useFakeTimers();
    try {
      // Stand-in for per-row FS/network work longer than Prisma's default 5 s
      // interactive-transaction timeout; the step still finishes and is marked.
      const transactions = vi.fn(() => {
        throw new Error('per-row work must not run in a transaction');
      });
      const ledger = {
        wasApplied: vi.fn().mockResolvedValue(false),
        markApplied: vi.fn().mockResolvedValue(undefined),
      };
      const service = new BackfillService(
        { $transaction: transactions } as never,
        ledger as never,
      );

      const run = (service as any)._runOneTimeStepOutsideTransaction(
        'slow per-row step',
        () => new Promise<void>((resolve) => setTimeout(resolve, 6_000)),
      );
      await vi.advanceTimersByTimeAsync(6_000);
      await run;

      expect(transactions).not.toHaveBeenCalled();
      expect(ledger.markApplied).toHaveBeenCalledWith(
        'backfill:slow per-row step',
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('BackfillService — fal Kling default models', () => {
  it('moves every retired fal default to v2.5 without rewriting other settings or jobs', async () => {
    const tx = makeTx();
    await makeService(tx).backfill();

    expect(tx.orgDefaultModel.updateMany).toHaveBeenCalledTimes(6);
    for (const operation of ['text-to-video', 'image-to-video']) {
      for (const legacyModel of [
        `fal-ai/kling-video/v1.6/standard/${operation}`,
        `fal-ai/kling-video/v1.6/pro/${operation}`,
        `fal-ai/kling-video/v2/master/${operation}`,
      ]) {
        expect(tx.orgDefaultModel.updateMany).toHaveBeenCalledWith({
          where: { domain: 'media', providerId: 'fal', model: legacyModel },
          data: { model: `fal-ai/kling-video/v2.5-turbo/pro/${operation}` },
        });
      }
    }
    for (const [args] of tx.orgDefaultModel.updateMany.mock.calls) {
      expect(Object.keys(args.data)).toEqual(['model']);
    }
  });
});

describe('BackfillService — agent design preview visibility', () => {
  type Row = {
    id: string;
    name: string;
    originalName: string;
    metadata: unknown;
  };

  const makeFileTx = (rows: Row[]) => ({
    file: {
      findMany: vi.fn().mockResolvedValue(rows),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
  });

  const runStep = (tx: ReturnType<typeof makeFileTx>) => {
    const service = new BackfillService({} as never);
    return (service as any).backfillAgentDesignPreviews(tx);
  };

  it('queries only image rows named like the agent output that lack the marker', async () => {
    const tx = makeFileTx([]);

    await runStep(tx);

    expect(tx.file.findMany).toHaveBeenCalledWith({
      where: {
        deletedAt: null,
        type: 'image',
        metadata: { path: ['internal'], equals: expect.anything() },
        name: { startsWith: 'design-preview-' },
      },
      select: { id: true, name: true, originalName: true, metadata: true },
      orderBy: { id: 'asc' },
      take: 100,
    });
  });

  it('stamps agent preview rows through updateMany without dropping metadata', async () => {
    const tx = makeFileTx([
      {
        id: 'file-1',
        name: 'design-preview-1.png',
        originalName: 'design-preview-1.png',
        metadata: { mimeType: 'image/png', fileSize: 42 },
      },
      {
        id: 'file-2',
        name: 'design-preview-2.png',
        originalName: 'design-preview-2.png',
        metadata: null,
      },
    ]);

    await runStep(tx);

    expect(tx.file.updateMany).toHaveBeenCalledTimes(2);
    expect(tx.file.updateMany).toHaveBeenNthCalledWith(1, {
      where: { id: 'file-1', deletedAt: null },
      data: {
        metadata: { mimeType: 'image/png', fileSize: 42, internal: 'design-preview' },
      },
    });
    expect(tx.file.updateMany).toHaveBeenNthCalledWith(2, {
      where: { id: 'file-2', deletedAt: null },
      data: { metadata: { internal: 'design-preview' } },
    });
  });

  it('leaves rows that are not the agent tool output visible', async () => {
    const tx = makeFileTx([
      {
        // A user upload can share the prefix; the agent always wrote .png with
        // a numeric timestamp.
        id: 'file-1',
        name: 'design-preview-hero.png',
        originalName: 'design-preview-hero.png',
        metadata: null,
      },
      {
        // A /files/save-media row: the client chose a name in the agent's
        // format, but originalName differs, so the agent did not write it.
        id: 'file-2',
        name: 'design-preview-1733000000003.png',
        originalName: 'my-photo.png',
        metadata: null,
      },
    ]);

    await runStep(tx);

    expect(tx.file.updateMany).not.toHaveBeenCalled();
  });

  it('is a no-op when there are no legacy rows', async () => {
    const tx = makeFileTx([]);

    await expect(runStep(tx)).resolves.toBeUndefined();
    expect(tx.file.updateMany).not.toHaveBeenCalled();
  });
});

describe('BackfillService — TIFF media rows', () => {
  type Row = {
    id: string;
    path: string;
    name: string;
    originalName: string | null;
    type: string;
    metadata: Record<string, unknown> | null;
    organizationId: string;
    folderId: string | null;
    storageProviderId: string | null;
    fileSize: number;
  };

  type PostRow = { id: string; image: string; deletedAt: Date | null };

  const row = (overrides: Partial<Row> & Pick<Row, 'id' | 'path' | 'type'>): Row => ({
    name: 'scan.tif',
    originalName: null,
    metadata: null,
    organizationId: 'org-1',
    folderId: null,
    storageProviderId: null,
    fileSize: 0,
    ...overrides,
  });

  // Two 3×2 grayscale pages, same fixture as tiff-conversion.spec.ts.
  const MULTI_PAGE_TIFF = Buffer.from(
    'SUkqAAgAAAAKAAABAwABAAAAAwAAAAEBAwABAAAAAgAAAAIBAwABAAAACAAAAAMBAwABAAAAAQAAAAYBAwABAAAAAQAAABEBBAABAAAABAEAABUBAwABAAAAAQAAABYBAwABAAAAAgAAABcBBAABAAAABgAAABwBAwABAAAAAQAAAIYAAAAKAAABAwABAAAAAwAAAAEBAwABAAAAAgAAAAIBAwABAAAACAAAAAMBAwABAAAAAQAAAAYBAwABAAAAAQAAABEBBAABAAAACgEAABUBAwABAAAAAQAAABYBAwABAAAAAgAAABcBBAABAAAABgAAABwBAwABAAAAAQAAAAAAAAAAQIDA4P8KFB4oMjw=',
    'base64'
  );

  const makeTiff = (width = 37, height = 21) =>
    sharp({
      create: { width, height, channels: 3, background: { r: 255, g: 0, b: 0 } },
    })
      .tiff()
      .toBuffer();

  const makeStorage = (objects: Map<string, Buffer>) => {
    let writes = 0;
    const written: Array<{ path: string; buffer: Buffer; contentType?: string }> =
      [];
    const removed: string[] = [];
    const adapter = {
      readFile: vi.fn(async (path: string) => {
        const bytes = objects.get(path);
        if (!bytes) throw new Error(`missing object ${path}`);
        return bytes;
      }),
      readFileStream: vi.fn(async (path: string) => {
        const bytes = objects.get(path);
        if (!bytes) throw new Error(`missing object ${path}`);
        return Readable.from([bytes]);
      }),
      writeBuffer: vi.fn(async (buffer: Buffer, contentType?: string) => {
        const path = `https://cdn.example.com/converted-${++writes}.png`;
        const copy = Buffer.from(buffer);
        objects.set(path, copy);
        written.push({ path, buffer: copy, contentType });
        return path;
      }),
      removeFile: vi.fn(async (path: string) => {
        if (!objects.delete(path)) throw new Error(`missing object ${path}`);
        removed.push(path);
      }),
      deleteFile: vi.fn(async (path: string) => {
        objects.delete(path);
        removed.push(path);
      }),
    };
    const resolveAdapterForFile = vi.fn(async () => ({
      adapter,
      configId: 'r2-1',
    }));
    const resolveAdapterForFolder = vi.fn(async () => adapter);
    return {
      storage: { resolveAdapterForFile, resolveAdapterForFolder },
      adapter,
      written,
      removed,
      resolveAdapterForFile,
      resolveAdapterForFolder,
    };
  };

  const makeFileDelegate = (data: Row[]) => {
    const findMany = vi.fn(async (args: any) => {
      const excludesSkipped =
        Array.isArray(args.where.OR) &&
        args.where.OR.some(
          (clause: any) =>
            clause?.metadata?.path?.[0] === 'tiffBackfillSkipped',
        );
      let matching = data
        .filter((row) => row.type === args.where.type)
        .filter((row) => row.path.toLowerCase().includes('.tif'))
        .filter(
          (row) =>
            !excludesSkipped ||
            !(
              row.metadata &&
              typeof row.metadata === 'object' &&
              (row.metadata as Record<string, unknown>).tiffBackfillSkipped ===
                true
            ),
        )
        .sort((a, b) => a.id.localeCompare(b.id));
      if (args.where.id?.gt) {
        matching = matching.filter((row) => row.id > args.where.id.gt);
      }
      if (args.cursor) {
        // Prisma ANDs the cursor into the WHERE (after the type filter already
        // dropped the just-converted cursor row), then applies OFFSET skip.
        matching = matching.filter((row) => row.id >= args.cursor.id);
        matching = matching.slice(args.skip ?? 0);
      }
      return matching.slice(0, args.take).map((row) => ({
        id: row.id,
        path: row.path,
        name: row.name,
        originalName: row.originalName,
        metadata: row.metadata,
        organizationId: row.organizationId,
        folderId: row.folderId,
        storageProviderId: row.storageProviderId,
        fileSize: row.fileSize,
      }));
    });
    const updateMany = vi.fn(async (args: any) => {
      let count = 0;
      for (const row of data) {
        if (row.id !== args.where.id || row.type !== args.where.type) continue;
        if (args.where.path !== undefined && row.path !== args.where.path) {
          continue;
        }
        if (args.where.name !== undefined && row.name !== args.where.name) {
          continue;
        }
        if (
          args.where.originalName !== undefined &&
          row.originalName !== args.where.originalName
        ) {
          continue;
        }
        if (args.where.metadata) {
          const expected = args.where.metadata.equals;
          const matches =
            expected === Prisma.DbNull
              ? row.metadata === null
              : JSON.stringify(row.metadata) === JSON.stringify(expected);
          if (!matches) continue;
        }
        Object.assign(row, args.data);
        count += 1;
      }
      return { count };
    });
    return { findMany, updateMany };
  };

  const makePostDelegate = (posts: PostRow[]) => ({
    findFirst: vi.fn(async (args: any) => {
      for (const post of posts) {
        if (args.where.deletedAt === null && post.deletedAt !== null) continue;
        const image = args.where.image;
        if (typeof image === 'string') {
          if (post.image !== image) continue;
        } else if (image && typeof image.contains === 'string') {
          if (!post.image.includes(image.contains)) continue;
        }
        return { id: post.id };
      }
      return null;
    }),
  });

  const makeFileTx = (rows: Row[], posts: PostRow[] = []) => {
    const data = rows.map((row) => ({ ...row }));
    return {
      tx: {
        file: makeFileDelegate(data),
        post: makePostDelegate(posts),
      },
      data,
    };
  };

  const runStep = (tx: { file: unknown; post: unknown }, storage: unknown) =>
    (
      new BackfillService(
        {} as never,
        undefined,
        undefined,
        storage as never,
      ) as any
    ).backfillTiffMediaTypes(tx);

  it('converts a legacy TIFF row to a PNG object and updates the row', async () => {
    const tiff = await makeTiff();
    const objects = new Map([['/uploads/scan.tif', tiff]]);
    const { storage, written, removed } = makeStorage(objects);
    const { tx, data } = makeFileTx([
      row({
        id: 'file-1',
        path: '/uploads/scan.tif',
        name: 'scan.tif',
        originalName: 'Scan.TIFF',
        type: 'document',
        metadata: {
          originalName: 'scan.tif',
          mimeType: 'application/octet-stream',
        },
        fileSize: tiff.length,
      }),
    ]);

    await runStep(tx, storage);

    expect(written).toHaveLength(1);
    expect(written[0].contentType).toBe('image/png');
    // PNG signature — the stored bytes are a real PNG, not a relabelled TIFF.
    expect(written[0].buffer.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    expect(data[0]).toEqual({
      id: 'file-1',
      path: written[0].path,
      name: 'scan.png',
      originalName: 'Scan.png',
      type: 'image',
      metadata: {
        originalName: 'scan.tif',
        mimeType: 'image/png',
        width: 37,
        height: 21,
        originalTiffPath: '/uploads/scan.tif',
      },
      organizationId: 'org-1',
      folderId: null,
      storageProviderId: null,
      fileSize: written[0].buffer.length,
      storageIdentityKeys: expect.any(Array),
    });
    expect(data[0].storageIdentityKeys).toEqual(
      expect.arrayContaining(['path:/uploads/scan.tif']),
    );
    // The original TIFF object is kept so the customer's bytes stay recoverable.
    expect(removed).toEqual([]);
    expect(objects.has('/uploads/scan.tif')).toBe(true);
    expect(objects.get('/uploads/scan.tif')).toBe(tiff);
    expect(objects.get(written[0].path)).toHaveLength(written[0].buffer.length);
  });

  it('leaves a multi-page TIFF untouched as a document and does not re-read it on the next run', async () => {
    const objects = new Map([['/uploads/scan.tif', MULTI_PAGE_TIFF]]);
    const { storage, written, removed, adapter } = makeStorage(objects);
    const { tx, data } = makeFileTx([
      row({
        id: 'file-1',
        path: '/uploads/scan.tif',
        type: 'document',
        fileSize: MULTI_PAGE_TIFF.length,
      }),
    ]);

    await runStep(tx, storage);

    expect(adapter.readFileStream).toHaveBeenCalledWith('/uploads/scan.tif');
    expect(written).toHaveLength(0);
    expect(removed).toHaveLength(0);
    // The deterministic skip is stamped so the next boot excludes the row.
    expect(tx.file.updateMany).toHaveBeenCalledTimes(1);
    expect(data[0].metadata).toEqual({ tiffBackfillSkipped: true });
    expect(data[0].type).toBe('document');
    expect(data[0].path).toBe('/uploads/scan.tif');
    expect(objects.get('/uploads/scan.tif')).toBe(MULTI_PAGE_TIFF);

    await runStep(tx, storage);

    expect(adapter.readFileStream).toHaveBeenCalledTimes(1);
    expect(tx.file.updateMany).toHaveBeenCalledTimes(1);
    expect(data[0].type).toBe('document');
    expect(data[0].path).toBe('/uploads/scan.tif');
  });

  it('skips a file above the size cap before reading it', async () => {
    const objects = new Map([['/uploads/huge.tif', await makeTiff()]]);
    const { storage, written, removed, adapter, resolveAdapterForFile } =
      makeStorage(objects);
    const { tx, data } = makeFileTx([
      row({
        id: 'file-1',
        path: '/uploads/huge.tif',
        type: 'document',
        fileSize: UPLOAD_LIMITS.image.maxBytes + 1,
      }),
    ]);

    await runStep(tx, storage);

    expect(adapter.readFile).not.toHaveBeenCalled();
    expect(adapter.readFileStream).not.toHaveBeenCalled();
    expect(resolveAdapterForFile).not.toHaveBeenCalled();
    expect(written).toHaveLength(0);
    expect(removed).toHaveLength(0);
    expect(tx.file.updateMany).toHaveBeenCalledTimes(1);
    expect(data[0].metadata).toEqual({ tiffBackfillSkipped: true });
    expect(data[0].type).toBe('document');
    expect(objects.has('/uploads/huge.tif')).toBe(true);
  });

  it('skips metadata-declared oversize TIFFs and caps unknown-size streams', async () => {
    const tiff = await makeTiff();
    const oversized = new Map([
      ['/uploads/meta-huge.tif', tiff],
      ['/uploads/stream-huge.tif', tiff],
    ]);
    const { storage, written, removed, adapter } = makeStorage(oversized);
    const { tx, data } = makeFileTx([
      row({
        id: 'file-1',
        path: '/uploads/meta-huge.tif',
        type: 'document',
        metadata: { fileSize: UPLOAD_LIMITS.image.maxBytes + 1 },
      }),
      row({
        id: 'file-2',
        path: '/uploads/stream-huge.tif',
        type: 'document',
        fileSize: 0,
      }),
    ]);
    const originalStream = adapter.readFileStream.getMockImplementation()!;
    adapter.readFileStream.mockImplementation(async (path: string) => {
      const bytes = oversized.get(path);
      if (!bytes) throw new Error(`missing object ${path}`);
      if (path === '/uploads/stream-huge.tif') {
        return Readable.from([
          Buffer.alloc(UPLOAD_LIMITS.image.maxBytes + 1, 1),
        ]);
      }
      return originalStream(path);
    });

    await runStep(tx, storage);

    expect(adapter.readFile).not.toHaveBeenCalled();
    // Only the stream row was read; the metadata-declared row was skipped.
    expect(adapter.readFileStream).toHaveBeenCalledTimes(1);
    expect(adapter.readFileStream).toHaveBeenCalledWith(
      '/uploads/stream-huge.tif',
    );
    expect(written).toHaveLength(0);
    expect(removed).toHaveLength(0);
    expect(tx.file.updateMany).toHaveBeenCalledTimes(2);
    expect(data.map((row) => row.type)).toEqual(['document', 'document']);
    expect(data[0].metadata).toMatchObject({
      fileSize: UPLOAD_LIMITS.image.maxBytes + 1,
      tiffBackfillSkipped: true,
    });
    expect(data[1].metadata).toMatchObject({ tiffBackfillSkipped: true });
    expect(oversized.get('/uploads/meta-huge.tif')).toBe(tiff);
    expect(oversized.get('/uploads/stream-huge.tif')).toBe(tiff);
  });

  it('resolves the adapter from File.storageProviderId when the row is unfiled', async () => {
    const tiff = await makeTiff();
    const objects = new Map([['https://cdn.example.com/org-1/scan.tif', tiff]]);
    const { storage, resolveAdapterForFile, resolveAdapterForFolder } =
      makeStorage(objects);
    const { tx } = makeFileTx([
      row({
        id: 'file-1',
        path: 'https://cdn.example.com/org-1/scan.tif',
        type: 'document',
        folderId: null,
        storageProviderId: 'r2-1',
      }),
    ]);

    await (
      new BackfillService({} as never, undefined, undefined, storage as never) as any
    ).backfillTiffMediaTypes(tx);

    expect(resolveAdapterForFile).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'file-1',
        folderId: null,
        storageProviderId: 'r2-1',
      }),
      'org-1'
    );
    expect(resolveAdapterForFolder).not.toHaveBeenCalled();
  });

  it('matches .tiff, upper-case extensions and query strings on remote paths', async () => {
    const tiff = await makeTiff();
    const objects = new Map([
      ['https://cdn.example.com/SCAN.TIFF?sig=abc', tiff],
      ['/uploads/scan.Tif', tiff],
    ]);
    const { storage, written } = makeStorage(objects);
    const { tx, data } = makeFileTx([
      row({
        id: 'file-1',
        path: 'https://cdn.example.com/SCAN.TIFF?sig=abc',
        type: 'document',
      }),
      row({ id: 'file-2', path: '/uploads/scan.Tif', type: 'document' }),
    ]);

    await runStep(tx, storage);

    expect(written).toHaveLength(2);
    expect(data.map((row) => row.type)).toEqual(['image', 'image']);
    expect(data.map((row) => row.metadata?.mimeType)).toEqual([
      'image/png',
      'image/png',
    ]);
  });

  it('leaves non-TIFF documents and already-classified rows alone', async () => {
    const { storage, written, removed } = makeStorage(new Map());
    const { tx, data } = makeFileTx([
      row({ id: 'file-1', path: '/docs/report.pdf', type: 'document' }),
      row({ id: 'file-2', path: '/uploads/already.tif', type: 'image' }),
    ]);

    await runStep(tx, storage);

    expect(written).toHaveLength(0);
    expect(removed).toHaveLength(0);
    expect(data.map((row) => row.type)).toEqual(['document', 'image']);
  });

  it('continues past an undecodable object and leaves it a document', async () => {
    const tiff = await makeTiff();
    const objects = new Map([
      ['/uploads/broken.tif', Buffer.from('not a tiff')],
      ['/uploads/good.tif', tiff],
    ]);
    const { storage, written, removed } = makeStorage(objects);
    const { tx, data } = makeFileTx([
      row({ id: 'file-1', path: '/uploads/broken.tif', type: 'document' }),
      row({ id: 'file-2', path: '/uploads/good.tif', type: 'document' }),
    ]);

    await runStep(tx, storage);

    expect(data.map((row) => row.type)).toEqual(['document', 'image']);
    expect(data[0].metadata).toEqual({ tiffBackfillSkipped: true });
    expect(data[1].metadata?.mimeType).toBe('image/png');
    expect(data[1].metadata?.originalTiffPath).toBe('/uploads/good.tif');
    expect(written).toHaveLength(1);
    expect(removed).toEqual([]);
    expect(objects.has('/uploads/good.tif')).toBe(true);
  });

  it('keeps the TIFF object when a live post still references it', async () => {
    const tiff = await makeTiff();
    const objects = new Map([['/uploads/scan.tif', tiff]]);
    const { storage, written, removed } = makeStorage(objects);
    const { tx, data } = makeFileTx(
      [row({ id: 'file-1', path: '/uploads/scan.tif', type: 'document' })],
      [
        {
          id: 'post-1',
          // Post.image is the JSON text of the media array, not the bare path.
          image: JSON.stringify([
            { id: 'file-1', path: '/uploads/scan.tif', alt: 'scan' },
          ]),
          deletedAt: null,
        },
      ],
    );

    await runStep(tx, storage);

    expect(written).toHaveLength(1);
    expect(data[0].type).toBe('image');
    expect(data[0].path).toBe(written[0].path);
    expect(removed).toHaveLength(0);
    expect(objects.has('/uploads/scan.tif')).toBe(true);
  });

  it('keeps the original TIFF even when no live post references it', async () => {
    const tiff = await makeTiff();
    const objects = new Map([['/uploads/scan.tif', tiff]]);
    const { storage, removed } = makeStorage(objects);
    const { tx, data } = makeFileTx(
      [row({ id: 'file-1', path: '/uploads/scan.tif', type: 'document' })],
      [
        {
          id: 'post-deleted',
          image: JSON.stringify([{ path: '/uploads/scan.tif' }]),
          deletedAt: new Date(),
        },
        {
          id: 'post-other',
          image: JSON.stringify([{ path: '/uploads/other.png' }]),
          deletedAt: null,
        },
      ],
    );

    await runStep(tx, storage);

    expect(data[0].type).toBe('image');
    expect(removed).toEqual([]);
    expect(objects.get('/uploads/scan.tif')).toBe(tiff);
  });

  it('is a no-op on a second run', async () => {
    const tiff = await makeTiff();
    const objects = new Map([['/uploads/scan.tif', tiff]]);
    const { storage, written, removed } = makeStorage(objects);
    const { tx, data } = makeFileTx([
      row({ id: 'file-1', path: '/uploads/scan.tif', type: 'document' }),
    ]);

    await runStep(tx, storage);
    await runStep(tx, storage);

    expect(tx.file.updateMany).toHaveBeenCalledTimes(1);
    expect(written).toHaveLength(1);
    expect(removed).toEqual([]);
    expect(data[0].type).toBe('image');
  });

  it('converts a backlog in id-ordered pages', async () => {
    const tiff = await makeTiff();
    const rows = Array.from({ length: 501 }, (_, index) =>
      row({
        id: `file-${String(index).padStart(4, '0')}`,
        path: `/uploads/scan-${index}.tif`,
        type: 'document',
      }),
    );
    const objects = new Map(rows.map((row) => [row.path, tiff]));
    const { storage } = makeStorage(objects);
    const { tx, data } = makeFileTx(rows);

    await runStep(tx, storage);

    expect(tx.file.findMany).toHaveBeenCalledTimes(2);
    expect(tx.file.updateMany).toHaveBeenCalledTimes(501);
    expect(data.every((row) => row.type === 'image')).toBe(true);
    expect(data.every((row) => row.path.endsWith('.png'))).toBe(true);
  });

  it('runs outside the boot transaction so a large backlog cannot time out', async () => {
    const tiff = await makeTiff();
    const rows = Array.from({ length: 501 }, (_, index) =>
      row({
        id: `file-${String(index).padStart(4, '0')}`,
        path: `/uploads/scan-${index}.tif`,
        type: 'document',
      }),
    );
    const objects = new Map(rows.map((row) => [row.path, tiff]));
    const { storage } = makeStorage(objects);
    const data = rows.map((row) => ({ ...row }));
    const tx = makeTx();
    tx.file = makeFileDelegate(data);
    tx.post.findFirst.mockResolvedValue(null);
    const prisma = {
      $transaction: vi.fn(async (fn: (t: Tx) => Promise<void>) => fn(tx)),
      file: makeFileDelegate(data),
      post: { findFirst: vi.fn().mockResolvedValue(null) },
    };

    await new BackfillService(
      prisma as never,
      undefined,
      undefined,
      storage as never,
    ).backfill();

    expect(prisma.file.updateMany).toHaveBeenCalledTimes(501);
    expect(data.every((row) => row.type === 'image')).toBe(true);
    const txTiffQueries = tx.file.findMany.mock.calls.filter(
      ([args]: any[]) => args?.where?.type === 'document',
    );
    expect(txTiffQueries).toHaveLength(0);
  });

  it('leaves a row alone when its metadata changed after the read', async () => {
    const tiff = await makeTiff();
    const objects = new Map([['/uploads/scan.tif', tiff]]);
    const { storage, written, removed } = makeStorage(objects);
    const { tx, data } = makeFileTx([
      row({
        id: 'file-1',
        path: '/uploads/scan.tif',
        type: 'document',
        metadata: { originalName: 'scan.tif' },
      }),
    ]);
    const read = tx.file.findMany.getMockImplementation()!;
    tx.file.findMany.mockImplementationOnce(async (args: any) => {
      const rows = await (read as any)(args);
      // A concurrent request edits the row between our SELECT and UPDATE.
      data[0].metadata = { originalName: 'scan.tif', editedByUser: true };
      return rows;
    });

    await runStep(tx, storage);

    expect(tx.file.updateMany).toHaveBeenCalledTimes(1);
    expect(data[0].type).toBe('document');
    expect(data[0].metadata).toEqual({
      originalName: 'scan.tif',
      editedByUser: true,
    });
    // The PNG written for the failed compare-and-set is cleaned up, and the
    // TIFF is left in place for the next boot.
    expect(written).toHaveLength(1);
    expect(removed).toEqual([written[0].path]);
    expect(objects.has('/uploads/scan.tif')).toBe(true);
  });

  it('leaves a row alone when it was renamed after the read', async () => {
    const tiff = await makeTiff();
    const objects = new Map([['/uploads/scan.tif', tiff]]);
    const { storage, written, removed } = makeStorage(objects);
    const { tx, data } = makeFileTx([
      row({ id: 'file-1', path: '/uploads/scan.tif', type: 'document' }),
    ]);
    const read = tx.file.findMany.getMockImplementation()!;
    tx.file.findMany.mockImplementationOnce(async (args: any) => {
      const rows = await (read as any)(args);
      // A concurrent rename lands between our SELECT and UPDATE.
      data[0].name = 'renamed.tif';
      return rows;
    });

    await runStep(tx, storage);

    expect(tx.file.updateMany).toHaveBeenCalledTimes(1);
    expect(data[0].type).toBe('document');
    expect(data[0].name).toBe('renamed.tif');
    expect(written).toHaveLength(1);
    expect(removed).toEqual([written[0].path]);
    expect(objects.has('/uploads/scan.tif')).toBe(true);
  });
});

describe('BackfillService — LOCAL storage mount repair (KAN-1442)', () => {
  it('detaches folders bound to LOCAL configs and clears the bogus mounted flag', async () => {
    const tx = makeTx();

    await makeService(tx).backfill();

    expect(tx.fileFolder.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.fileFolder.updateMany).toHaveBeenCalledWith({
      where: { storageProvider: { is: { type: 'LOCAL' } } },
      data: { storageProviderId: null },
    });
    expect(tx.storageProviderConfig.updateMany).toHaveBeenCalledWith({
      where: { type: 'LOCAL', mounted: true },
      data: { mounted: false },
    });
  });
});

describe('BackfillService — inline TIFF design assets', () => {
  type Row = {
    id: string;
    path: string;
    name: string;
    originalName: string | null;
    type: string;
    metadata: Record<string, unknown> | null;
    organizationId: string;
    folderId: string | null;
    storageProviderId: string | null;
    fileSize: number;
  };
  type DocRow = { id: string; doc: Record<string, unknown> };
  type DocKind = 'design' | 'designVersion' | 'designTemplate';

  const row = (overrides: Partial<Row> & Pick<Row, 'id' | 'path'>): Row => ({
    name: 'designer-inline-asset.tiff',
    originalName: null,
    type: 'image',
    metadata: {
      internal: 'design-asset',
      source: 'designer-inline',
      designerInlineSha256: 'old-tiff-hash',
      mime: 'image/tiff',
    },
    organizationId: 'org-1',
    folderId: null,
    storageProviderId: null,
    fileSize: 0,
    ...overrides,
  });

  const makeTiff = (width = 37, height = 21) =>
    sharp({
      create: { width, height, channels: 3, background: { r: 0, g: 128, b: 255 } },
    })
      .tiff()
      .toBuffer();

  const makeStorage = (objects: Map<string, Buffer>) => {
    let writes = 0;
    const written: Array<{ path: string; buffer: Buffer; contentType?: string }> =
      [];
    const removed: string[] = [];
    const adapter = {
      readFile: vi.fn(async (path: string) => {
        const bytes = objects.get(path);
        if (!bytes) throw new Error(`missing object ${path}`);
        return bytes;
      }),
      writeBuffer: vi.fn(async (buffer: Buffer, contentType?: string) => {
        const path = `https://cdn.example.com/inline-${++writes}.png`;
        const copy = Buffer.from(buffer);
        objects.set(path, copy);
        written.push({ path, buffer: copy, contentType });
        return path;
      }),
      removeFile: vi.fn(async (path: string) => {
        if (!objects.delete(path)) throw new Error(`missing object ${path}`);
        removed.push(path);
      }),
      deleteFile: vi.fn(async (path: string) => {
        objects.delete(path);
        removed.push(path);
      }),
    };
    const resolveAdapterForFile = vi.fn(async () => ({
      adapter,
      configId: 'r2-1',
    }));
    const resolveAdapterForFolder = vi.fn(async () => adapter);
    return {
      storage: { resolveAdapterForFile, resolveAdapterForFolder },
      adapter,
      written,
      removed,
      resolveAdapterForFile,
      resolveAdapterForFolder,
    };
  };

  const makeFileDelegate = (data: Row[]) => ({
    findMany: vi.fn(async (args: any) => {
      const excludesSkipped =
        Array.isArray(args.where.OR) &&
        args.where.OR.some(
          (clause: any) =>
            clause?.metadata?.path?.[0] === 'tiffBackfillSkipped',
        );
      let matching = data
        .filter((row) => row.type === args.where.type)
        .filter((row) => row.path.toLowerCase().includes('.tif'))
        .filter(
          (row) =>
            !excludesSkipped ||
            !(
              row.metadata &&
              typeof row.metadata === 'object' &&
              (row.metadata as Record<string, unknown>).tiffBackfillSkipped ===
                true
            ),
        )
        .sort((a, b) => a.id.localeCompare(b.id));
      if (args.where.id?.gt) {
        matching = matching.filter((row) => row.id > args.where.id.gt);
      }
      // Prisma returns fresh objects; do not hand the delegate's internal row
      // to the service (the update mutates the stored row in this fake).
      return matching
        .slice(0, args.take)
        .map((row) => ({ ...row, metadata: row.metadata && { ...row.metadata } }));
    }),
    updateMany: vi.fn(async (args: any) => {
      let count = 0;
      for (const row of data) {
        if (row.id !== args.where.id || row.type !== args.where.type) continue;
        if (args.where.path !== undefined && row.path !== args.where.path) {
          continue;
        }
        if (args.where.name !== undefined && row.name !== args.where.name) {
          continue;
        }
        if (
          args.where.originalName !== undefined &&
          row.originalName !== args.where.originalName
        ) {
          continue;
        }
        if (args.where.metadata) {
          const expected = args.where.metadata.equals;
          const matches =
            expected === Prisma.DbNull
              ? row.metadata === null
              : JSON.stringify(row.metadata) === JSON.stringify(expected);
          if (!matches) continue;
        }
        Object.assign(row, args.data);
        count += 1;
      }
      return { count };
    }),
  });

  const makeDocDelegate = (data: DocRow[]) => ({
    findUnique: vi.fn(async (args: any) =>
      data.find((row) => row.id === args.where.id) ?? null,
    ),
    updateMany: vi.fn(async (args: any) => {
      let count = 0;
      for (const row of data) {
        if (row.id !== args.where.id) continue;
        if (
          args.where.doc &&
          JSON.stringify(row.doc) !== JSON.stringify(args.where.doc.equals)
        ) {
          continue;
        }
        Object.assign(row, args.data);
        count += 1;
      }
      return { count };
    }),
  });

  const makeDb = (
    rows: Row[],
    docs: Record<DocKind, DocRow[]>,
  ) => {
    const data = rows.map((row) => ({ ...row, metadata: { ...row.metadata } }));
    const docData = {
      design: docs.design.map((row) => ({ ...row, doc: structuredClone(row.doc) })),
      designVersion: docs.designVersion.map((row) => ({
        ...row,
        doc: structuredClone(row.doc),
      })),
      designTemplate: docs.designTemplate.map((row) => ({
        ...row,
        doc: structuredClone(row.doc),
      })),
    };
    const db = {
      file: makeFileDelegate(data),
      design: makeDocDelegate(docData.design),
      designVersion: makeDocDelegate(docData.designVersion),
      designTemplate: makeDocDelegate(docData.designTemplate),
      $queryRaw: vi.fn(async (query: any) => {
        // The service passes the searched path as a SQL parameter; mirror the
        // `strpos(doc, $1) > 0` predicate so candidate scans (and the
        // reference check) only see documents that actually contain it.
        const needles = (Array.isArray(query?.values) ? query.values : [])
          .filter((value: unknown): value is string => typeof value === 'string');
        const matches = (doc: Record<string, unknown>) => {
          const text = JSON.stringify(doc);
          return needles.some((needle) => text.includes(needle));
        };
        return [
          ...docData.design
            .filter((row) => matches(row.doc))
            .map((row) => ({ kind: 'design', id: row.id, doc: row.doc })),
          ...docData.designVersion
            .filter((row) => matches(row.doc))
            .map((row) => ({ kind: 'designVersion', id: row.id, doc: row.doc })),
          ...docData.designTemplate
            .filter((row) => matches(row.doc))
            .map((row) => ({ kind: 'designTemplate', id: row.id, doc: row.doc })),
        ];
      }),
    };
    return { db, data, docData };
  };

  const runStep = (db: unknown, storage: unknown) =>
    (
      new BackfillService(
        {} as never,
        undefined,
        undefined,
        storage as never,
      ) as any
    ).backfillInlineTiffAssets(db);

  const designDoc = (src: string, fileId = 'file-1') => ({
    outputs: [{
      children: [{ id: 'element-1', src, fileId }],
      pages: [{ children: [{ id: 'element-2', src, fileId }] }],
    }],
  });

  it('resolves the adapter from File.storageProviderId when an inline asset is unfiled', async () => {
    const tiff = await makeTiff();
    const oldPath = 'https://cdn.example.com/org-1/design-asset.tif';
    const objects = new Map([[oldPath, tiff]]);
    const { storage, resolveAdapterForFile, resolveAdapterForFolder } =
      makeStorage(objects);
    const { db } = makeDb(
      [
        row({
          id: 'file-1',
          path: oldPath,
          folderId: null,
          storageProviderId: 'r2-1',
        }),
      ],
      {
        design: [{ id: 'design-1', doc: designDoc(oldPath) }],
        designVersion: [],
        designTemplate: [],
      }
    );

    await (
      new BackfillService({} as never, undefined, undefined, storage as never) as any
    ).backfillInlineTiffAssets(db);

    expect(resolveAdapterForFile).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'file-1',
        folderId: null,
        storageProviderId: 'r2-1',
      }),
      'org-1'
    );
    expect(resolveAdapterForFolder).not.toHaveBeenCalled();
  });

  it('skips an inline TIFF above the size cap before reading it', async () => {
    const oldPath = '/uploads/2026/01/01/design-asset.tif';
    const objects = new Map([[oldPath, await makeTiff()]]);
    const { storage, written, removed, adapter, resolveAdapterForFile } =
      makeStorage(objects);
    const { db, data, docData } = makeDb(
      [
        row({
          id: 'file-1',
          path: oldPath,
          fileSize: UPLOAD_LIMITS.image.maxBytes + 1,
        }),
      ],
      {
        design: [{ id: 'design-1', doc: designDoc(oldPath) }],
        designVersion: [],
        designTemplate: [],
      },
    );

    await runStep(db, storage);

    expect(adapter.readFile).not.toHaveBeenCalled();
    expect(resolveAdapterForFile).not.toHaveBeenCalled();
    expect(written).toHaveLength(0);
    expect(removed).toHaveLength(0);
    expect(data[0]).toMatchObject({
      id: 'file-1',
      path: oldPath,
      metadata: { tiffBackfillSkipped: true },
    });
    expect(docData.design[0].doc).toEqual(designDoc(oldPath));
    expect(objects.has(oldPath)).toBe(true);

    await runStep(db, storage);

    expect(adapter.readFile).not.toHaveBeenCalled();
    expect(resolveAdapterForFile).not.toHaveBeenCalled();
    expect(data[0].path).toBe(oldPath);
  });

  it('converts a stored inline TIFF to PNG and repoints design references', async () => {
    const tiff = await makeTiff();
    const oldPath = '/uploads/2026/01/01/design-asset.tif';
    const objects = new Map([[oldPath, tiff]]);
    const { storage, written, removed } = makeStorage(objects);
    const otherPath = '/uploads/2026/01/01/other.png';
    const { db, data, docData } = makeDb(
      [
        row({
          id: 'file-1',
          path: oldPath,
          fileSize: tiff.length,
        }),
      ],
      {
        design: [{ id: 'design-1', doc: designDoc(oldPath) }],
        designVersion: [{ id: 'version-1', doc: designDoc(oldPath) }],
        designTemplate: [{ id: 'template-1', doc: designDoc(oldPath) }],
      },
    );
    db.design = makeDocDelegate([
      ...docData.design,
      { id: 'design-2', doc: designDoc(otherPath) },
    ]);

    await runStep(db, storage);

    expect(written[0].contentType).toBe('image/png');
    const newPath = written[0].path;
    expect(Buffer.from(written[0].buffer).subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    expect(data[0]).toMatchObject({
      id: 'file-1',
      path: newPath,
      name: 'designer-inline-asset.png',
      type: 'image',
      fileSize: written[0].buffer.length,
      metadata: {
        source: 'designer-inline',
        mime: 'image/png',
        designerInlineSha256: crypto
          .createHash('sha256')
          .update(written[0].buffer)
          .digest('hex'),
        originalTiffPath: oldPath,
      },
    });
    expect(data[0].storageIdentityKeys).toEqual(
      expect.arrayContaining([`path:${oldPath}`]),
    );
    for (const doc of [
      ...docData.design,
      ...docData.designVersion,
      ...docData.designTemplate,
    ]) {
      expect(doc.doc).toMatchObject({
        outputs: [{
          children: [{ id: 'element-1', src: newPath, fileId: 'file-1' }],
          pages: [{ children: [{ id: 'element-2', src: newPath, fileId: 'file-1' }] }],
        }],
      });
    }
    // The unrelated design is untouched.
    expect(
      (db.design as any).updateMany.mock.calls.some(
        ([args]: any[]) => args.where.id === 'design-2',
      ),
    ).toBe(false);
    // The old TIFF object is deliberately kept: a Designer tab open across the
    // deploy can autosave the old `.tif` path back after the repoint, and that
    // path must still resolve in the editor/proxy.
    expect(removed).toEqual([]);
    expect(objects.has(oldPath)).toBe(true);
    expect(objects.has(newPath)).toBe(true);
  });

  it('retries a compare-and-set miss when another worker repoints the same design', async () => {
    const pathA = '/uploads/2026/01/01/a.tif';
    const pathB = '/uploads/2026/01/01/b.tif';
    const objects = new Map([
      [pathA, await makeTiff(5, 5)],
      [pathB, await makeTiff(6, 4)],
    ]);
    const { storage, written } = makeStorage(objects);
    const baseDoc = designDoc(pathA, 'file-a');
    baseDoc.outputs[0].children.push({
      id: 'element-3',
      src: pathB,
      fileId: 'file-b',
    });
    const { db, data, docData } = makeDb(
      [
        row({ id: 'file-a', path: pathA }),
        row({ id: 'file-b', path: pathB }),
      ],
      {
        design: [{ id: 'design-1', doc: baseDoc }],
        designVersion: [],
        designTemplate: [],
      },
    );

    // Both workers read the same pre-repoint snapshot: the first write wins the
    // compare-and-set and the second must re-read and retry instead of leaving
    // its `.tif` path in the document forever.
    const snapshot = structuredClone(baseDoc);
    const realFindUnique = db.design.findUnique;
    let reads = 0;
    let release!: () => void;
    const bothRead = new Promise<void>((resolve) => (release = resolve));
    db.design.findUnique = vi.fn(async (args: any) => {
      reads += 1;
      if (reads <= 2) {
        const captured = structuredClone(snapshot);
        if (reads === 2) release();
        await bothRead;
        return { id: 'design-1', doc: captured };
      }
      return realFindUnique(args);
    });

    await runStep(db, storage);

    const docText = JSON.stringify(docData.design[0].doc);
    expect(docText).not.toContain('.tif');
    for (const entry of written) {
      expect(docText).toContain(entry.path);
    }
    expect(data.map((row) => row.path).sort()).toEqual(
      written.map((entry) => entry.path).sort(),
    );
  });

  it('leaves the row retryable when its design reference cannot be repointed', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const oldPath = '/uploads/2026/01/01/retry.tif';
    const objects = new Map([[oldPath, await makeTiff()]]);
    const { storage, written, removed } = makeStorage(objects);
    const { db, data, docData } = makeDb(
      [row({ id: 'file-retry', path: oldPath })],
      {
        design: [{ id: 'design-1', doc: designDoc(oldPath, 'file-retry') }],
        designVersion: [],
        designTemplate: [],
      },
    );

    const realUpdateMany = db.design.updateMany;
    db.design.updateMany = vi.fn(async () => ({ count: 0 }));

    await runStep(db, storage);

    // The repoint never lands, so the File row stays on `.tif` for the next
    // boot to retry and the unreferenced PNG is dropped.
    expect(data[0].path).toBe(oldPath);
    expect(data[0].metadata).toMatchObject({ mime: 'image/tiff' });
    expect(docData.design[0].doc).toEqual(designDoc(oldPath, 'file-retry'));
    expect(written).toHaveLength(1);
    expect(removed).toEqual([written[0].path]);
    expect(objects.has(written[0].path)).toBe(false);

    // Once the compare-and-set works again, the same boot state converts.
    db.design.updateMany = realUpdateMany;
    const firstRunWrites = written.length;
    await runStep(db, storage);

    const newPath = written[firstRunWrites].path;
    expect(data[0]).toMatchObject({
      path: newPath,
      name: 'designer-inline-asset.png',
      metadata: { mime: 'image/png' },
    });
    const docText = JSON.stringify(docData.design[0].doc);
    expect(docText).toContain(newPath);
    expect(docText).not.toContain('.tif');
    // The old TIFF object is kept for a Designer tab that autosaves it back.
    expect(removed).toEqual([written[0].path]);
    expect(objects.has(oldPath)).toBe(true);
    warn.mockRestore();
  });

  it('skips a bad TIFF, logs it and leaves the row and references alone', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const oldPath = '/uploads/2026/01/01/broken.tif';
    const objects = new Map([[oldPath, Buffer.from('not a tiff')]]);
    const { storage, written, removed } = makeStorage(objects);
    const { db, data, docData } = makeDb(
      [row({ id: 'file-bad', path: oldPath })],
      {
        design: [{ id: 'design-1', doc: designDoc(oldPath, 'file-bad') }],
        designVersion: [],
        designTemplate: [],
      },
    );

    await runStep(db, storage);

    expect(written).toEqual([]);
    expect(removed).toEqual([]);
    expect(data[0]).toMatchObject({
      type: 'image',
      path: oldPath,
      metadata: {
        source: 'designer-inline',
        mime: 'image/tiff',
        tiffBackfillSkipped: true,
      },
    });
    expect(docData.design[0].doc).toEqual(designDoc(oldPath, 'file-bad'));
    expect(objects.has(oldPath)).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Inline TIFF design asset file-bad left unchanged'),
    );
    warn.mockRestore();
  });

  it('leaves TIFF image rows that are not inline design assets alone', async () => {
    const oldPath = '/uploads/2026/01/01/photo.tif';
    const objects = new Map([[oldPath, await makeTiff()]]);
    const { storage, written } = makeStorage(objects);
    const { db, data } = makeDb(
      [
        row({
          id: 'file-photo',
          path: oldPath,
          metadata: { source: 'pixabay', mime: 'image/tiff' },
        }),
      ],
      { design: [], designVersion: [], designTemplate: [] },
    );

    await runStep(db, storage);

    expect(written).toEqual([]);
    expect(data[0].path).toBe(oldPath);
    expect(data[0].metadata).toEqual({ source: 'pixabay', mime: 'image/tiff' });
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });
});


describe('BackfillService — reconciliation writes use compare-and-set', () => {
  let tx: Tx;

  beforeEach(() => {
    tx = makeTx();
  });

  it('never creates a second owner when the organization already has an enabled owner', async () => {
    tx.appRole.findMany.mockResolvedValue([
      { key: 'owner', id: 'role-owner' },
      { key: 'member', id: 'role-member' },
    ]);
    tx.userOrganization.groupBy.mockResolvedValue([{ organizationId: 'org-1' }]);
    tx.userOrganization.findMany.mockResolvedValue([
      {
        id: 'm-owner',
        roleId: 'role-owner',
        disabled: false,
        createdAt: new Date('2026-01-01'),
      },
      {
        id: 'm-1',
        roleId: null,
        disabled: false,
        createdAt: new Date('2026-01-02'),
      },
      {
        id: 'm-2',
        roleId: null,
        disabled: true,
        createdAt: new Date('2026-01-03'),
      },
    ]);

    const service = makeService(tx);
    await (service as any).backfillUserOrganizationRoles(tx);

    expect(tx.userOrganization.updateMany).toHaveBeenCalledTimes(2);
    expect(tx.userOrganization.updateMany).toHaveBeenCalledWith({
      where: { id: 'm-1', roleId: null },
      data: { roleId: 'role-member' },
    });
    expect(tx.userOrganization.updateMany).toHaveBeenCalledWith({
      where: { id: 'm-2', roleId: null },
      data: { roleId: 'role-member' },
    });
    expect(tx.userOrganization.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: { roleId: 'role-owner' } })
    );
  });

  it('counts an enabled owner holding any duplicate system owner role id', async () => {
    tx.appRole.findMany.mockResolvedValue([
      { key: 'owner', id: 'role-owner' },
      { key: 'owner', id: 'role-owner-dup' },
      { key: 'member', id: 'role-member' },
    ]);
    tx.userOrganization.groupBy.mockResolvedValue([{ organizationId: 'org-1' }]);
    tx.userOrganization.findMany.mockResolvedValue([
      {
        id: 'm-owner',
        roleId: 'role-owner-dup',
        disabled: false,
        createdAt: new Date('2026-01-01'),
      },
      {
        id: 'm-1',
        roleId: null,
        disabled: false,
        createdAt: new Date('2026-01-02'),
      },
    ]);

    const service = makeService(tx);
    await (service as any).backfillUserOrganizationRoles(tx);

    expect(tx.userOrganization.updateMany).toHaveBeenCalledWith({
      where: { id: 'm-1', roleId: null },
      data: { roleId: 'role-member' },
    });
  });

  it('promotes the earliest roleless membership when the only owner is disabled', async () => {
    tx.appRole.findMany.mockResolvedValue([
      { key: 'owner', id: 'role-owner' },
      { key: 'member', id: 'role-member' },
    ]);
    tx.userOrganization.groupBy.mockResolvedValue([{ organizationId: 'org-1' }]);
    tx.userOrganization.findMany.mockResolvedValue([
      {
        id: 'm-disabled-owner',
        roleId: 'role-owner',
        disabled: true,
        createdAt: new Date('2026-01-01'),
      },
      {
        id: 'm-1',
        roleId: null,
        disabled: false,
        createdAt: new Date('2026-01-02'),
      },
      {
        id: 'm-2',
        roleId: null,
        disabled: false,
        createdAt: new Date('2026-01-03'),
      },
    ]);

    const service = makeService(tx);
    await (service as any).backfillUserOrganizationRoles(tx);

    expect(tx.userOrganization.updateMany).toHaveBeenCalledWith({
      where: { id: 'm-1', roleId: null },
      data: { roleId: 'role-owner' },
    });
    expect(tx.userOrganization.updateMany).toHaveBeenCalledWith({
      where: { id: 'm-2', roleId: null },
      data: { roleId: 'role-member' },
    });
  });

  it('promotes the earliest roleless membership when an earlier membership already has a role', async () => {
    tx.appRole.findMany.mockResolvedValue([
      { key: 'owner', id: 'role-owner' },
      { key: 'member', id: 'role-member' },
      { key: 'viewer', id: 'role-viewer' },
    ]);
    tx.userOrganization.groupBy.mockResolvedValue([{ organizationId: 'org-1' }]);
    tx.userOrganization.findMany.mockResolvedValue([
      {
        id: 'm-viewer',
        roleId: 'role-viewer',
        disabled: false,
        createdAt: new Date('2026-01-01'),
      },
      {
        id: 'm-1',
        roleId: null,
        disabled: false,
        createdAt: new Date('2026-01-02'),
      },
    ]);

    const service = makeService(tx);
    await (service as any).backfillUserOrganizationRoles(tx);

    expect(tx.userOrganization.updateMany).toHaveBeenCalledWith({
      where: { id: 'm-1', roleId: null },
      data: { roleId: 'role-owner' },
    });
  });

  it('only assigns a role while the membership still has roleId null', async () => {
    tx.appRole.findMany.mockResolvedValue([
      { key: 'owner', id: 'role-owner' },
      { key: 'member', id: 'role-member' },
    ]);
    tx.userOrganization.groupBy.mockResolvedValue([{ organizationId: 'org-1' }]);
    tx.userOrganization.findMany.mockResolvedValue([
      { id: 'm-1', roleId: null, createdAt: new Date('2026-01-01') },
      { id: 'm-2', roleId: null, createdAt: new Date('2026-01-02') },
    ]);
    // A concurrent role assignment changed the row after the scan.
    tx.userOrganization.updateMany.mockResolvedValue({ count: 0 });

    const service = makeService(tx);
    await (service as any).backfillUserOrganizationRoles(tx);

    expect(tx.userOrganization.updateMany).toHaveBeenCalledWith({
      where: { id: 'm-1', roleId: null },
      data: { roleId: 'role-owner' },
    });
    expect(tx.userOrganization.updateMany).toHaveBeenCalledWith({
      where: { id: 'm-2', roleId: null },
      data: { roleId: 'role-member' },
    });
  });

  it('writes the same storage fingerprint the live save path computes', async () => {
    tx.storageProviderConfig.findMany.mockResolvedValue([
      {
        id: 'spc-1',
        organizationId: 'org-1',
        type: 'S3',
        region: 'us-east-1',
        bucket: 'bucket',
        endpoint: null,
        credentials: encryptCredentials({ accessKeyId: 'AKIA-test' }),
      },
    ]);
    tx.storageProviderConfig.updateMany.mockResolvedValue({ count: 0 });

    const service = makeService(tx);
    await (service as any).backfillStorageProviderFingerprints(tx);

    expect(tx.storageProviderConfig.updateMany).toHaveBeenCalledWith({
      where: { id: 'spc-1', accountFingerprint: null },
      data: { accountFingerprint: accountFingerprint('S3', 'AKIA-test') },
    });
    // SHA-256, not the old 16-char SHA-1 of the encrypted blob.
    expect(
      tx.storageProviderConfig.updateMany.mock.calls[0][0].data.accountFingerprint,
    ).toHaveLength(64);
  });

  it('keys a Backblaze B2 fingerprint on keyId like StorageService', async () => {
    tx.storageProviderConfig.findMany.mockResolvedValue([
      {
        id: 'spc-b2',
        organizationId: 'org-1',
        type: 'BACKBLAZE_B2',
        credentials: encryptCredentials({ keyId: 'b2-key', applicationKey: 'secret' }),
      },
    ]);

    const service = makeService(tx);
    await (service as any).backfillStorageProviderFingerprints(tx);

    expect(tx.storageProviderConfig.updateMany).toHaveBeenCalledWith({
      where: { id: 'spc-b2', accountFingerprint: null },
      data: { accountFingerprint: accountFingerprint('BACKBLAZE_B2', 'b2-key') },
    });
  });

  it('leaves a storage fingerprint unset when credentials are missing or unreadable', async () => {
    tx.storageProviderConfig.findMany.mockResolvedValue([
      { id: 'spc-none', organizationId: 'org-1', type: 'S3', credentials: null },
      { id: 'spc-junk', organizationId: 'org-1', type: 'S3', credentials: 'not-encrypted' },
    ]);

    const service = makeService(tx);
    await (service as any).backfillStorageProviderFingerprints(tx);

    expect(tx.storageProviderConfig.updateMany).not.toHaveBeenCalled();
  });

  it('writes the same short-link fingerprint the live save path computes', async () => {
    tx.orgShortLinkConfig.findMany.mockResolvedValue([
      {
        id: 'sl-1',
        organizationId: 'org-1',
        identifier: 'slug',
        version: 'v1',
        name: null,
        customDomain: 'go.example.com',
        accountFingerprint: null,
        credentials: encryptCredentials({ token: 'abc', secret: 'def' }),
      },
    ]);
    tx.orgShortLinkConfig.updateMany.mockResolvedValue({ count: 0 });

    const service = makeService(tx);
    await (service as any).backfillShortLinkConfigs(tx);

    expect(tx.orgShortLinkConfig.updateMany).toHaveBeenCalledWith({
      where: { id: 'sl-1', name: null, accountFingerprint: null },
      data: {
        name: 'slug',
        accountFingerprint: accountFingerprint(
          'slug',
          'go.example.com',
          'secret=def&token=abc',
        ),
      },
    });
  });

  it('leaves a field that was already set out of the predicate and the data', async () => {
    tx.orgShortLinkConfig.findMany.mockResolvedValue([
      {
        id: 'sl-2',
        identifier: 'slug',
        name: null,
        accountFingerprint: 'abc123',
        credentials: 'credentials',
      },
    ]);
    tx.orgShortLinkConfig.updateMany.mockResolvedValue({ count: 0 });

    const service = makeService(tx);
    await (service as any).backfillShortLinkConfigs(tx);

    // Only the still-null name is a write target; the existing fingerprint is
    // left out of both the predicate and the data.
    expect(tx.orgShortLinkConfig.updateMany).toHaveBeenCalledWith({
      where: { id: 'sl-2', name: null },
      data: { name: 'slug' },
    });
  });
});

describe('BackfillService — loop backfills continue past vanished rows', () => {
  const firstRowGone = () =>
    vi.fn().mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });

  it('keeps assigning roles to later user organizations after one is gone', async () => {
    const tx = {
      appRole: {
        findMany: vi.fn().mockResolvedValue([
          { key: 'owner', id: 'r-owner' },
          { key: 'member', id: 'r-member' },
        ]),
      },
      userOrganization: {
        groupBy: vi.fn().mockResolvedValue([{ organizationId: 'org-1' }]),
        findMany: vi.fn().mockResolvedValue([
          { id: 'uo-1', roleId: null },
          { id: 'uo-2', roleId: null },
        ]),
        updateMany: firstRowGone(),
      },
    };

    const service = new BackfillService({} as never);
    await expect(
      (service as any).backfillUserOrganizationRoles(tx),
    ).resolves.toBeUndefined();
    expect(tx.userOrganization.updateMany).toHaveBeenNthCalledWith(2, {
      where: { id: 'uo-2', roleId: null },
      data: { roleId: 'r-member' },
    });
  });

  it('keeps fingerprinting later storage configs after one is gone', async () => {
    const config = (id: string, key: string) => ({
      id,
      organizationId: 'org-1',
      type: 'S3',
      region: 'us-east-1',
      bucket: 'bucket',
      endpoint: null,
      credentials: encryptCredentials({ accessKeyId: key }),
    });
    const tx = {
      storageProviderConfig: {
        findMany: vi
          .fn()
          .mockResolvedValue([config('s-1', 'AKIA-one'), config('s-2', 'AKIA-two')]),
        findFirst: vi.fn().mockResolvedValue(null),
        updateMany: firstRowGone(),
      },
    };

    const service = new BackfillService({} as never);
    await expect(
      (service as any).backfillStorageProviderFingerprints(tx),
    ).resolves.toBeUndefined();
    expect(tx.storageProviderConfig.updateMany).toHaveBeenNthCalledWith(2, {
      where: { id: 's-2', accountFingerprint: null },
      data: { accountFingerprint: accountFingerprint('S3', 'AKIA-two') },
    });
  });

  it('keeps naming later short-link configs after one is gone', async () => {
    const config = (id: string) => ({
      id,
      organizationId: 'org-1',
      name: null,
      identifier: 'bitly',
      version: 'v1',
      accountFingerprint: 'already-set',
      credentials: 'credentials',
    });
    const tx = {
      orgShortLinkConfig: {
        findMany: vi
          .fn()
          .mockResolvedValue([config('l-1'), config('l-2')]),
        findFirst: vi.fn().mockResolvedValue(null),
        updateMany: firstRowGone(),
      },
    };

    const service = new BackfillService({} as never);
    await expect(
      (service as any).backfillShortLinkConfigs(tx),
    ).resolves.toBeUndefined();
    expect(tx.orgShortLinkConfig.updateMany).toHaveBeenNthCalledWith(2, {
      where: { id: 'l-2', name: null },
      data: { name: 'bitly' },
    });
  });

  it('keeps rewriting later double-encoded file metadata after one is gone', async () => {
    const raw1 = JSON.stringify({ a: 1 });
    const raw2 = JSON.stringify({ b: 2 });
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([
        { id: 'f-1', metadata: raw1 },
        { id: 'f-2', metadata: raw2 },
      ]),
      file: { updateMany: firstRowGone() },
    };

    const service = new BackfillService({} as never);
    await expect(
      (service as any).backfillFileMetadataJson(tx),
    ).resolves.toBeUndefined();
    expect(tx.file.updateMany).toHaveBeenNthCalledWith(2, {
      where: { id: 'f-2', metadata: { equals: raw2 } },
      data: { metadata: { b: 2 } },
    });
  });
});

describe('BackfillService — channel analytics attribution backfill', () => {
  const originalUseInngest = process.env.USE_INNGEST;

  beforeEach(() => {
    process.env.USE_INNGEST = 'true';
  });

  afterEach(() => {
    if (originalUseInngest === undefined) {
      delete process.env.USE_INNGEST;
    } else {
      process.env.USE_INNGEST = originalUseInngest;
    }
    vi.restoreAllMocks();
  });

  function makeAttributionService(integrations: Array<{ id: string; organizationId: string }>) {
    const tx = makeTx();
    // The client-level legacy re-encryption step scans `integration` too; only
    // the enqueue query (type: 'social') returns the attribution fixtures.
    const findMany = vi.fn(async (args: { where?: { type?: string } }) =>
      args?.where?.type === 'social' ? integrations : [],
    );
    const prisma = {
      $transaction: vi.fn(async (fn: (t: Tx) => Promise<void>) => fn(tx)),
      integration: { findMany },
    };
    const ledger = {
      wasApplied: vi.fn().mockResolvedValue(false),
      markApplied: vi.fn().mockResolvedValue(undefined),
    };
    return {
      service: new BackfillService(prisma as never, ledger as never),
      findMany,
      ledger,
    };
  }

  it('enqueues one 90-day backfill per affected integration and marks it applied', async () => {
    const send = vi
      .spyOn(inngest, 'send')
      .mockResolvedValue({ ids: [] } as never);
    const { service, findMany, ledger } = makeAttributionService([
      { id: 'int-x', organizationId: 'org-1' },
      { id: 'int-tt', organizationId: 'org-2' },
    ]);

    await service.backfill();

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          type: 'social',
          providerIdentifier: {
            in: expect.arrayContaining([
              'x',
              'instagram',
              'instagram-standalone',
              'threads',
              'tiktok',
            ]),
          },
          deletedAt: null,
        }),
      })
    );
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenNthCalledWith(1, {
      id: 'analytics-attribution-backfill:int-x',
      name: 'analytics/backfill',
      data: { integrationId: 'int-x', organizationId: 'org-1' },
    });
    expect(send).toHaveBeenNthCalledWith(2, {
      id: 'analytics-attribution-backfill:int-tt',
      name: 'analytics/backfill',
      data: { integrationId: 'int-tt', organizationId: 'org-2' },
    });
    expect(ledger.markApplied).toHaveBeenCalledWith(
      'backfill:channel analytics attribution backfill'
    );
  });

  it('does not enqueue again once the marker is applied', async () => {
    const send = vi
      .spyOn(inngest, 'send')
      .mockResolvedValue({ ids: [] } as never);
    const { service, findMany, ledger } = makeAttributionService([]);
    ledger.wasApplied.mockImplementation(async (key: string) =>
      key === 'backfill:channel analytics attribution backfill'
    );

    await service.backfill();

    expect(findMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ type: 'social' }),
      })
    );
    expect(send).not.toHaveBeenCalled();
  });
});

describe('BackfillService — Mastodon favourites into post lastLikes', () => {
  let tx: Tx;
  let ledger: {
    wasApplied: ReturnType<typeof vi.fn>;
    markApplied: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    tx = makeTx();
    ledger = {
      wasApplied: vi.fn().mockResolvedValue(false),
      markApplied: vi.fn().mockResolvedValue(undefined),
    };
  });

  const makeServiceWithLedger = () => {
    const prisma = {
      ...tx,
      $transaction: vi.fn(async (fn: (t: Tx) => Promise<void>) => fn(tx)),
    };
    return new BackfillService(
      prisma as never,
      ledger as never,
    );
  };

  it('fills a post older than the sweep window from its favourites snapshot and keeps an existing counter', async () => {
    tx.post.findMany.mockResolvedValue([
      { id: 'post-old', lastLikes: null, publishDate: new Date('2026-01-01') },
      { id: 'post-existing', lastLikes: 5, publishDate: new Date('2026-01-01') },
    ]);
    tx.postAnalyticsSnapshot.findMany.mockResolvedValue([
      { postId: 'post-old', metric: 'favorites', value: 10, date: new Date('2026-01-02') },
      { postId: 'post-old', metric: 'replies', value: 2, date: new Date('2026-01-02') },
      { postId: 'post-existing', metric: 'favorites', value: 99, date: new Date('2026-01-02') },
    ]);

    await makeServiceWithLedger().backfill();

    expect(tx.post.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          lastLikes: null,
          integration: {
            providerIdentifier: {
              in: expect.arrayContaining(['mastodon']),
            },
          },
        }),
      }),
    );
    expect(tx.postAnalyticsSnapshot.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          postId: { in: ['post-old', 'post-existing'] },
          metric: { in: expect.arrayContaining(['favorites', 'replies']) },
        }),
      }),
    );
    expect(tx.post.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.post.updateMany).toHaveBeenCalledWith({
      where: { id: 'post-old', lastLikes: null },
      data: { lastLikes: 10 },
    });
    expect(ledger.markApplied).toHaveBeenCalledWith(
      'backfill:Mastodon favourites into post lastLikes',
    );
  });

  it('is a no-op after the ledger marks the step applied', async () => {
    ledger.wasApplied.mockResolvedValue(true);

    await makeServiceWithLedger().backfill();

    expect(tx.post.findMany).not.toHaveBeenCalled();
    expect(tx.post.updateMany).not.toHaveBeenCalled();
  });

  it('prefers reactions over favorites and does not touch posts without a like snapshot', async () => {
    tx.post.findMany.mockResolvedValue([
      { id: 'post-reactions', lastLikes: null, publishDate: new Date('2026-01-01') },
      { id: 'post-empty', lastLikes: null, publishDate: new Date('2026-01-01') },
    ]);
    tx.postAnalyticsSnapshot.findMany.mockResolvedValue([
      { postId: 'post-reactions', metric: 'reactions', value: 12, date: new Date('2026-01-02') },
      { postId: 'post-reactions', metric: 'favorites', value: 3, date: new Date('2026-01-02') },
      { postId: 'post-empty', metric: 'replies', value: 4, date: new Date('2026-01-02') },
    ]);

    await makeServiceWithLedger().backfill();

    expect(tx.post.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.post.updateMany).toHaveBeenCalledWith({
      where: { id: 'post-reactions', lastLikes: null },
      data: { lastLikes: 12 },
    });
  });

  it('repairs every post across a batch boundary when the last post of a batch is filled', async () => {
    const posts = Array.from({ length: 501 }, (_, index) => ({
      id: `post-${String(index).padStart(4, '0')}`,
      lastLikes: null as number | null,
      integration: { providerIdentifier: 'mastodon' },
    }));

    tx.post.findMany.mockImplementation(async (args: any) => {
      let rows = posts.filter((post) => {
        if (
          args.where.lastLikes !== undefined &&
          post.lastLikes !== args.where.lastLikes
        ) {
          return false;
        }
        const providers = args.where.integration?.providerIdentifier?.in;
        if (
          providers &&
          !providers.includes(post.integration.providerIdentifier)
        ) {
          return false;
        }
        if (args.where.id?.gt !== undefined && !(post.id > args.where.id.gt)) {
          return false;
        }
        return true;
      });
      if (args.cursor) {
        rows = rows.filter((post) => post.id >= args.cursor.id);
      }
      if (args.skip) rows = rows.slice(args.skip);
      return rows.slice(0, args.take);
    });
    tx.post.updateMany.mockImplementation(async (args: any) => {
      const post = posts.find((candidate) => candidate.id === args.where.id);
      if (!post || post.lastLikes !== null) return { count: 0 };
      post.lastLikes = args.data.lastLikes;
      return { count: 1 };
    });
    tx.postAnalyticsSnapshot.findMany.mockImplementation(async (args: any) =>
      args.where.postId.in.map((postId: string) => ({
        postId,
        metric: 'favorites',
        value: 7,
      })),
    );

    await makeServiceWithLedger().backfill();

    expect(posts.some((post) => post.lastLikes === null)).toBe(false);
    expect(tx.post.updateMany).toHaveBeenCalledTimes(501);
  });
});

describe('BackfillService — file storage provenance reconciliation (KAN-1171/KAN-2743)', () => {
  const originalFrontend = process.env.FRONTEND_URL;
  const originalStorageProvider = process.env.STORAGE_PROVIDER;
  const originalS3Env = {
    S3_ACCESS_KEY_ID: process.env.S3_ACCESS_KEY_ID,
    S3_SECRET_ACCESS_KEY: process.env.S3_SECRET_ACCESS_KEY,
    S3_BUCKET: process.env.S3_BUCKET,
    S3_REGION: process.env.S3_REGION,
    S3_PUBLIC_URL: process.env.S3_PUBLIC_URL,
  };

  afterEach(() => {
    if (originalFrontend === undefined) delete process.env.FRONTEND_URL;
    else process.env.FRONTEND_URL = originalFrontend;
    if (originalStorageProvider === undefined) delete process.env.STORAGE_PROVIDER;
    else process.env.STORAGE_PROVIDER = originalStorageProvider;
    for (const [key, value] of Object.entries(originalS3Env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('reconciles NULL rows from the stored path and leaves populated rows untouched', async () => {
    process.env.FRONTEND_URL = 'https://app.example.com';
    const tx = makeTx();
    tx.storageProviderConfig.findMany.mockResolvedValue([
      {
        id: 'r2-1',
        organizationId: 'org-1',
        type: 'CLOUDFLARE_R2',
        publicUrl: 'https://cdn.r2.example.com',
        bucket: 'byo-bucket',
        region: 'auto',
      },
    ] as any);
    tx.file.findMany
      .mockResolvedValueOnce([
        // A: generated on platform, then moved into a BYO folder.
        {
          id: 'a',
          organizationId: 'org-1',
          path: 'https://cdn.r2.example.com/a.png',
          storageProviderId: null,
        },
        // B: already carries a folder-derived value; never overwrite it (even
        // though this mocked page ignores the NULL filter).
        {
          id: 'b',
          organizationId: 'org-1',
          path: 'https://app.example.com/uploads/b.png',
          storageProviderId: 'r2-1',
        },
        // Already correct: NULL platform path resolves to NULL (no write).
        {
          id: 'c',
          organizationId: 'org-1',
          path: 'https://app.example.com/uploads/c.png',
          storageProviderId: null,
        },
        // Unmatched NULL path: keep the value it already had (no write).
        {
          id: 'd',
          organizationId: 'org-1',
          path: 'https://unknown.example.com/d.png',
          storageProviderId: null,
        },
      ] as any)
      .mockResolvedValueOnce([]);

    await (makeService(tx) as any).backfillFileStorageProvenance(tx);

    expect(tx.storageProviderConfig.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({ endpoint: true }),
      }),
    );
    expect(tx.file.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          storageProviderId: null,
          organizationId: { in: ['org-1'] },
        },
        orderBy: { id: 'asc' },
      }),
    );
    expect(tx.file.updateMany).toHaveBeenCalledWith({
      where: { id: 'a', storageProviderId: null },
      data: { storageProviderId: 'r2-1' },
    });
    expect(tx.file.updateMany).toHaveBeenCalledTimes(1);
  });

  it('selects endpoint and repairs NULL rows moved to a custom-endpoint S3 provider', async () => {
    process.env.FRONTEND_URL = 'https://app.example.com';
    const tx = makeTx();
    tx.storageProviderConfig.findMany.mockResolvedValue([
      {
        id: 'byo-1',
        organizationId: 'org-1',
        type: 'S3_COMPATIBLE',
        publicUrl: null,
        bucket: 'media',
        region: 'us-east-1',
        endpoint: 'https://minio.example.com',
      },
    ] as any);
    tx.file.findMany
      .mockResolvedValueOnce([
        // Generated on platform, then moved to the custom-endpoint bucket.
        {
          id: 'a',
          organizationId: 'org-1',
          path: 'https://minio.example.com/media/org-1/video.mp4',
          storageProviderId: null,
        },
        // Already populated: must not be rewritten by the NULL-only pass.
        {
          id: 'b',
          organizationId: 'org-1',
          path: 'https://app.example.com/uploads/org-1/moved.png',
          storageProviderId: 'byo-1',
        },
      ] as any)
      .mockResolvedValueOnce([]);

    await (makeService(tx) as any).backfillFileStorageProvenance(tx);

    expect(tx.storageProviderConfig.findMany).toHaveBeenCalledWith({
      select: expect.objectContaining({ endpoint: true }),
    });
    expect(tx.file.updateMany).toHaveBeenCalledWith({
      where: { id: 'a', storageProviderId: null },
      data: { storageProviderId: 'byo-1' },
    });
    expect(tx.file.updateMany).toHaveBeenCalledTimes(1);
  });

  it('continues past a vanished row when writing provenance', async () => {
    process.env.FRONTEND_URL = 'https://app.example.com';
    const tx = makeTx();
    tx.storageProviderConfig.findMany.mockResolvedValue([
      {
        id: 'r2-1',
        organizationId: 'org-1',
        type: 'CLOUDFLARE_R2',
        publicUrl: 'https://cdn.r2.example.com',
        bucket: 'byo-bucket',
        region: 'auto',
      },
    ] as any);
    tx.file.findMany
      .mockResolvedValueOnce([
        {
          id: 'a',
          organizationId: 'org-1',
          path: 'https://cdn.r2.example.com/a.png',
          storageProviderId: null,
        },
        {
          id: 'b',
          organizationId: 'org-1',
          path: 'https://cdn.r2.example.com/b.png',
          storageProviderId: null,
        },
      ] as any)
      .mockResolvedValueOnce([]);
    tx.file.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });

    await expect(
      (makeService(tx) as any).backfillFileStorageProvenance(tx),
    ).resolves.toBeUndefined();

    expect(tx.file.updateMany).toHaveBeenCalledTimes(2);
    expect(tx.file.updateMany).toHaveBeenNthCalledWith(2, {
      where: { id: 'b', storageProviderId: null },
      data: { storageProviderId: 'r2-1' },
    });
  });

  it('runs the NULL-only scan outside $transaction, includes trashed rows, and is not ledger-gated', async () => {
    process.env.FRONTEND_URL = 'https://app.example.com';
    const tx = makeTx();
    // The provenance step must read/write through `prisma`, not the per-step tx.
    let provenanceCalls = 0;
    const prisma = {
      $transaction: vi.fn(async (fn: (t: Tx) => Promise<void>) => fn(tx)),
      storageProviderConfig: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'r2-1',
            organizationId: 'org-1',
            type: 'CLOUDFLARE_R2',
            publicUrl: 'https://cdn.r2.example.com',
            bucket: 'byo-bucket',
            region: 'auto',
          },
        ]),
      },
      file: {
        // Row A is trashed and platform-written but its bytes were moved to R2.
        // Only the provenance scan selects `storageProviderId`; earlier scans
        // (e.g. TIFF backfill) also read `prisma.file` and must not consume it.
        findMany: vi.fn(async (args: any) => {
          if (!args?.select?.storageProviderId) return [];
          return provenanceCalls++ === 0
            ? [
                {
                  id: 'a',
                  organizationId: 'org-1',
                  path: 'https://cdn.r2.example.com/a.png',
                  storageProviderId: null,
                  deletedAt: new Date(),
                },
              ]
            : [];
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const ledger = {
      // Simulate a deployment where the one-time markers are already applied.
      wasApplied: vi
        .fn()
        .mockImplementation(
          async (key: string) =>
            key === 'backfill:file storage provenance' ||
            key === 'backfill:file storage provenance repair',
        ),
      markApplied: vi.fn().mockResolvedValue(undefined),
    };

    await new BackfillService(prisma as never, ledger as never).backfill();

    expect(prisma.file.updateMany).toHaveBeenCalledWith({
      where: { id: 'a', storageProviderId: null },
      data: { storageProviderId: 'r2-1' },
    });
    expect(ledger.markApplied).not.toHaveBeenCalledWith(
      'backfill:file storage provenance',
    );
    const provenanceCall = prisma.file.findMany.mock.calls.find(
      (call) => call[0]?.select?.storageProviderId,
    );
    expect(provenanceCall?.[0]?.where).toEqual({
      storageProviderId: null,
      organizationId: { in: ['org-1'] },
    });
    expect(provenanceCall?.[0]?.where).not.toHaveProperty('deletedAt');
  });

  it('repairs a NULL row inserted after the ledger marker on the next boot without rewriting a correct row', async () => {
    process.env.FRONTEND_URL = 'https://app.example.com';
    const tx = makeTx();
    const rows: Array<{
      id: string;
      organizationId: string;
      path: string;
      storageProviderId: string | null;
    }> = [];
    const file = {
      findMany: vi.fn(async (args: any) => {
        if (!args?.select?.storageProviderId) return [];
        return rows
          .filter(
            (row) =>
              row.storageProviderId === args.where?.storageProviderId &&
              (!args.where?.id?.gt || row.id > args.where.id.gt),
          )
          .sort((a, b) => a.id.localeCompare(b.id))
          .slice(0, args.take);
      }),
      updateMany: vi.fn(async (args: any) => {
        if (args.data?.storageProviderId === undefined) return { count: 1 };
        let count = 0;
        for (const row of rows) {
          if (
            row.id === args.where.id &&
            row.storageProviderId === args.where.storageProviderId
          ) {
            row.storageProviderId = args.data.storageProviderId;
            count += 1;
          }
        }
        return { count };
      }),
    };
    const prisma = {
      $transaction: vi.fn(async (fn: (t: Tx) => Promise<void>) => fn(tx)),
      storageProviderConfig: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'r2-1',
            organizationId: 'org-1',
            type: 'CLOUDFLARE_R2',
            publicUrl: 'https://cdn.r2.example.com',
            bucket: 'byo-bucket',
            region: 'auto',
          },
        ]),
      },
      file,
    };
    const ledger = {
      wasApplied: vi
        .fn()
        .mockImplementation(
          async (key: string) => key === 'backfill:file storage provenance',
        ),
      markApplied: vi.fn().mockResolvedValue(undefined),
    };
    const service = new BackfillService(prisma as never, ledger as never);

    // First boot with no rows.
    await service.backfill();
    expect(file.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ storageProviderId: expect.anything() }) }),
    );

    // A v1.x replica writes a NULL row after the old marker was recorded, and
    // an already-correct platform row exists alongside it.
    rows.push(
      {
        id: 'late',
        organizationId: 'org-1',
        path: 'https://cdn.r2.example.com/late.png',
        storageProviderId: null,
      },
      {
        id: 'ok',
        organizationId: 'org-1',
        path: 'https://app.example.com/uploads/ok.png',
        storageProviderId: null,
      },
    );
    file.updateMany.mockClear();

    // Next boot self-heals the NULL BYO row; the correct platform row keeps NULL.
    await service.backfill();

    expect(file.updateMany).toHaveBeenCalledWith({
      where: { id: 'late', storageProviderId: null },
      data: { storageProviderId: 'r2-1' },
    });
    expect(file.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'ok', storageProviderId: null } }),
    );
    expect(rows.find((row) => row.id === 'late')?.storageProviderId).toBe('r2-1');
    expect(rows.find((row) => row.id === 'ok')?.storageProviderId).toBeNull();
  });

  it('repairs wrong non-NULL provenance from the path and leaves ambiguous prefixes untouched', async () => {
    process.env.FRONTEND_URL = 'https://app.example.com';
    const tx = makeTx();
    tx.storageProviderConfig.findMany.mockResolvedValue([
      {
        id: 'r2-1',
        organizationId: 'org-1',
        type: 'CLOUDFLARE_R2',
        publicUrl: 'https://cdn.r2.example.com',
        bucket: 'byo-bucket',
        region: 'auto',
      },
      {
        // Nested under r2's public URL: the longest prefix resolves this path
        // to a different owner, but it also matches r2's own prefix.
        id: 'nested-1',
        organizationId: 'org-1',
        type: 'S3_COMPATIBLE',
        publicUrl: 'https://cdn.r2.example.com/nested',
        bucket: 'nested-bucket',
        region: 'us-east-1',
        endpoint: null,
      },
    ] as any);
    tx.file.findMany
      .mockResolvedValueOnce([
        // Folder-derived BYO id, but its bytes live on platform storage.
        {
          id: 'wrong',
          organizationId: 'org-1',
          path: 'https://app.example.com/uploads/org-1/video.mp4',
          storageProviderId: 'r2-1',
        },
        // Already correct: path matches the current provider.
        {
          id: 'correct',
          organizationId: 'org-1',
          path: 'https://cdn.r2.example.com/correct.png',
          storageProviderId: 'r2-1',
        },
        // Ambiguous: matches both r2's prefix and the nested config's prefix.
        {
          id: 'ambiguous',
          organizationId: 'org-1',
          path: 'https://cdn.r2.example.com/nested/maybe.png',
          storageProviderId: 'r2-1',
        },
        // Unmatched path: keep the current value.
        {
          id: 'unmatched',
          organizationId: 'org-1',
          path: 'https://unknown.example.com/u.png',
          storageProviderId: 'r2-1',
        },
      ] as any)
      .mockResolvedValueOnce([]);

    await (makeService(tx) as any).repairFileStorageProvenance(tx);

    expect(tx.file.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          storageProviderId: { not: null },
          organizationId: { in: ['org-1'] },
        },
        orderBy: { id: 'asc' },
      }),
    );
    expect(tx.file.updateMany).toHaveBeenCalledWith({
      where: { id: 'wrong', storageProviderId: 'r2-1' },
      data: { storageProviderId: null },
    });
    expect(tx.file.updateMany).toHaveBeenCalledTimes(1);
  });

  it('leaves LOCAL-config provenance untouched under an S3 platform base while repairing a wrong BYO row', async () => {
    process.env.FRONTEND_URL = 'https://app.example.com';
    process.env.STORAGE_PROVIDER = 's3';
    process.env.S3_ACCESS_KEY_ID = 'key';
    process.env.S3_SECRET_ACCESS_KEY = 'secret';
    process.env.S3_BUCKET = 'platform-bucket';
    process.env.S3_REGION = 'us-east-1';
    process.env.S3_PUBLIC_URL = 'https://platform-bucket.example.com';
    const tx = makeTx();
    tx.storageProviderConfig.findMany.mockResolvedValue([
      {
        id: 'local-1',
        organizationId: 'org-1',
        type: 'LOCAL',
        publicUrl: null,
        bucket: null,
        region: null,
        endpoint: null,
      },
      {
        id: 'r2-1',
        organizationId: 'org-1',
        type: 'CLOUDFLARE_R2',
        publicUrl: 'https://cdn.r2.example.com',
        bucket: 'byo-bucket',
        region: 'auto',
        endpoint: null,
      },
    ] as any);
    tx.file.findMany
      .mockResolvedValueOnce([
        // LOCAL provenance on a LOCAL /uploads path is a distinct backend when
        // the platform base is S3: keep the LOCAL id.
        {
          id: 'local-row',
          organizationId: 'org-1',
          path: 'https://app.example.com/uploads/org-1/local.png',
          storageProviderId: 'local-1',
        },
        {
          id: 'local-bare-row',
          organizationId: 'org-1',
          path: '/uploads/org-1/local.png',
          storageProviderId: 'local-1',
        },
        // Folder-derived BYO id whose bytes live on platform storage: repair it.
        {
          id: 'wrong-byo',
          organizationId: 'org-1',
          path: 'https://app.example.com/uploads/org-1/video.mp4',
          storageProviderId: 'r2-1',
        },
      ] as any)
      .mockResolvedValueOnce([]);

    await (makeService(tx) as any).repairFileStorageProvenance(tx);

    expect(tx.file.updateMany).toHaveBeenCalledWith({
      where: { id: 'wrong-byo', storageProviderId: 'r2-1' },
      data: { storageProviderId: null },
    });
    expect(tx.file.updateMany).toHaveBeenCalledTimes(1);
  });

  it('does not scan File on boot for a platform-only deployment', async () => {
    process.env.FRONTEND_URL = 'https://app.example.com';
    const tx = makeTx();
    const fileFindMany = vi.fn(async () => []);
    const fileUpdateMany = vi.fn(async () => ({ count: 0 }));
    const prisma = {
      ...tx,
      $transaction: vi.fn(async (fn: (t: Tx) => Promise<void>) => fn(tx)),
      $queryRaw: vi.fn().mockResolvedValue([]),
      storageProviderConfig: {
        findMany: vi.fn(async (args: any) => {
          // The secret re-encryption scan selects credentials; keep it empty
          // so this stub only feeds the provenance context.
          if (args?.select?.credentials) return [];
          return [
            {
              id: 'local-1',
              organizationId: 'org-1',
              type: 'LOCAL',
              publicUrl: null,
              bucket: null,
              region: null,
              endpoint: null,
            },
          ];
        }),
      },
      file: {
        findMany: fileFindMany,
        updateMany: fileUpdateMany,
        update: vi.fn(),
      },
    };
    const ledger = {
      wasApplied: vi.fn().mockResolvedValue(false),
      markApplied: vi.fn().mockResolvedValue(undefined),
    };

    await new BackfillService(prisma as never, ledger as never).backfill();

    const provenanceScans = fileFindMany.mock.calls.filter(
      (call) => (call[0] as any)?.select?.storageProviderId,
    );
    expect(provenanceScans).toHaveLength(0);
    expect(fileUpdateMany).not.toHaveBeenCalled();
  });
});

describe('BackfillService — storage identity key reconciliation (KAN-2307)', () => {
  it('refreshes nonempty path/thumbnail-only rows with generated-poster identities and the schema marker', async () => {
    const queryRaw = vi
      .fn()
      .mockResolvedValueOnce([
        {
          id: 'legacy-poster-row',
          organizationId: 'org-1',
          path: 'https://app.example.com/uploads/org-1/video.mp4',
          thumbnail: 'https://app.example.com/uploads/org-1/%2e/2026/01/15/thumb.jpg',
          metadata: {
            generatedPosterUrl:
              'https://app.example.com/uploads/org-1/2026/01/15/./poster.jpg',
          },
        },
      ]);
    const file = { updateMany: vi.fn().mockResolvedValue({ count: 1 }) };
    const db = { file, $queryRaw: queryRaw };

    await (new BackfillService({} as never) as any).backfillFileStorageIdentityKeys(db);

    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(file.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'legacy-poster-row',
        NOT: { storageIdentityKeys: { has: 'storage-identity:v5' } },
      },
      data: {
        storageIdentityKeys: expect.arrayContaining([
          'storage-identity:v5',
          'path:https://app.example.com/uploads/org-1/video.mp4',
          'path:https://app.example.com/uploads/org-1/2026/01/15/poster.jpg',
          'key:org-1:2026/01/15/poster.jpg',
          'path:https://app.example.com/uploads/org-1/2026/01/15/thumb.jpg',
        ]),
      },
    });
  });

  it('pages every row missing the marker in the Prisma fallback path', async () => {
    const file = {
      findMany: vi
        .fn()
        .mockResolvedValueOnce([
          {
            id: 'empty-row',
            organizationId: 'org-1',
            path: 'https://app.example.com/uploads/org-1/empty.png',
            thumbnail: null,
            metadata: null,
          },
        ]),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    };
    const db = { file };

    await (new BackfillService({} as never) as any).backfillFileStorageIdentityKeys(db);

    expect(file.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          NOT: { storageIdentityKeys: { has: 'storage-identity:v5' } },
        },
        orderBy: { id: 'asc' },
      }),
    );
    expect(file.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          storageIdentityKeys: expect.arrayContaining([
            'storage-identity:v5',
            'path:https://app.example.com/uploads/org-1/empty.png',
          ]),
        },
      }),
    );
  });

  it('reconciles a v4-marked converted TIFF row with the v5 marker and original-TIFF identity', async () => {
    const pngPath = 'https://app.example.com/uploads/org-1/scan.png';
    const tiffPath = 'https://app.example.com/uploads/org-1/scan.tif';
    const queryRaw = vi.fn().mockResolvedValueOnce([
      {
        id: 'converted-tiff-row',
        organizationId: 'org-1',
        path: pngPath,
        thumbnail: null,
        metadata: { originalTiffPath: tiffPath },
        storageProviderId: null,
      },
    ]);
    const file = { updateMany: vi.fn().mockResolvedValue({ count: 1 }) };
    const db = { file, $queryRaw: queryRaw };

    await (new BackfillService({} as never) as any).backfillFileStorageIdentityKeys(db);

    expect(file.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'converted-tiff-row',
        NOT: { storageIdentityKeys: { has: 'storage-identity:v5' } },
      },
      data: {
        storageIdentityKeys: expect.arrayContaining([
          'storage-identity:v5',
          `path:${pngPath}`,
          `path:${tiffPath}`,
        ]),
      },
    });
  });
});

describe('BackfillService — periodic storage identity reconciliation (KAN-2716)', () => {
  it('reconciles missing-marker rows repeatedly and reports the healed count', async () => {
    const queryRaw = vi
      .fn()
      .mockResolvedValueOnce([
        {
          id: 'row-1',
          organizationId: 'org-1',
          path: 'https://pub-x.r2.dev//abc.png',
          thumbnail: 'https://example.com/a/',
          metadata: null,
          storageProviderId: null,
        },
      ]);
    const file = { updateMany: vi.fn().mockResolvedValue({ count: 1 }) };
    const service = new BackfillService(
      { file, $queryRaw: queryRaw } as never,
      {} as never,
      undefined,
      {
        getOrgStoragePublicPrefixes: vi
          .fn()
          .mockResolvedValue(['https://pub-x.r2.dev/prod/']),
      } as never,
    ) as any;

    await expect(service.reconcileFileStorageIdentityKeys()).resolves.toBe(1);
    const data = file.updateMany.mock.calls[0][0].data.storageIdentityKeys;
    expect(data).not.toContain('unresolved');
    expect(data).toEqual(
      expect.arrayContaining([
        'storage-identity:v5',
        'path:https://pub-x.r2.dev/abc.png',
      ]),
    );
    expect(data.some((key: string) => key.includes('https://example.com'))).toBe(false);
  });
});

describe('BackfillService — storage identity reconciliation metadata failures (KAN-2486)', () => {
  it('writes only the unresolved guard when config metadata lookup rejects', async () => {
    const queryRaw = vi.fn().mockResolvedValueOnce([
      {
        id: 'row-1',
        organizationId: 'org-1',
        path: 'https://acct.r2.cloudflarestorage.com/bucket-a/dir/shared.png',
        thumbnail: null,
        metadata: null,
        storageProviderId: 'Q',
      },
    ]);
    const file = { updateMany: vi.fn().mockResolvedValue({ count: 1 }) };
    const db = { file, $queryRaw: queryRaw };
    const storage = {
      resolveStorageConfigIdsForPaths: vi.fn().mockResolvedValue(new Map()),
      getStorageIdentityMetadataForConfigs: vi
        .fn()
        .mockRejectedValue(new Error('metadata unavailable')),
    };

    await (new BackfillService(
      {} as never,
      {} as never,
      undefined,
      storage as never,
    ) as any).backfillFileStorageIdentityKeys(db);

    expect(file.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'row-1',
        NOT: { storageIdentityKeys: { has: 'storage-identity:v5' } },
      },
      data: { storageIdentityKeys: ['unresolved'] },
    });
  });
});
