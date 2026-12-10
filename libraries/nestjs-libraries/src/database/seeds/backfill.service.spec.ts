import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'crypto';
import { BackfillService } from './backfill.service';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';

type Tx = {
  appRole: { findMany: ReturnType<typeof vi.fn> };
  userOrganization: {
    groupBy: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
  };
  aIBrandProfile: { updateMany: ReturnType<typeof vi.fn> };
  storageProviderConfig: { findMany: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> };
  orgShortLinkConfig: { findMany: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> };
  aISystemSettings: {
    findFirst: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
  };
  aIOrgProviderConfig: { findMany: ReturnType<typeof vi.fn> };
  mediaProviderConfig: { upsert: ReturnType<typeof vi.fn>; findMany: ReturnType<typeof vi.fn> };
  orgDefaultModel: { updateMany: ReturnType<typeof vi.fn> };
  organization: { updateMany: ReturnType<typeof vi.fn> };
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
  };
  migrationLedger: { create: ReturnType<typeof vi.fn> };
  $queryRaw: ReturnType<typeof vi.fn>;
  // legacy secret re-encryption targets not already listed above
  // (findMany returns [] = nothing to rewrite)
  integration: {
    findMany: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
  };
  orgProviderConfiguration: { findMany: ReturnType<typeof vi.fn> };
  contentPackConfig: { findMany: ReturnType<typeof vi.fn> };
  orgVpnConfig: { findMany: ReturnType<typeof vi.fn> };
  authProviderConfig: { findMany: ReturnType<typeof vi.fn> };
};

const makeTx = (): Tx => ({
  appRole: { findMany: vi.fn().mockResolvedValue([]) },
  userOrganization: {
    groupBy: vi.fn().mockResolvedValue([]),
    findMany: vi.fn().mockResolvedValue([]),
    update: vi.fn(),
  },
  aIBrandProfile: { updateMany: vi.fn() },
  storageProviderConfig: { findMany: vi.fn().mockResolvedValue([]), update: vi.fn() },
  orgShortLinkConfig: { findMany: vi.fn().mockResolvedValue([]), update: vi.fn() },
  aISystemSettings: {
    findFirst: vi.fn().mockResolvedValue(null),
    findMany: vi.fn().mockResolvedValue([]),
    updateMany: vi.fn(),
  },
  aIOrgProviderConfig: { findMany: vi.fn().mockResolvedValue([]) },
  mediaProviderConfig: { upsert: vi.fn(), findMany: vi.fn().mockResolvedValue([]) },
  orgDefaultModel: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
  organization: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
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
  },
  migrationLedger: { create: vi.fn().mockResolvedValue({}) },
  $queryRaw: vi.fn().mockResolvedValue([{ now: new Date('2026-12-12T12:00:00Z') }]),
  integration: {
    findMany: vi.fn().mockResolvedValue([]),
    updateMany: vi.fn().mockResolvedValue({ count: 0 }),
  },
  orgProviderConfiguration: { findMany: vi.fn().mockResolvedValue([]) },
  contentPackConfig: { findMany: vi.fn().mockResolvedValue([]) },
  orgVpnConfig: { findMany: vi.fn().mockResolvedValue([]) },
  authProviderConfig: { findMany: vi.fn().mockResolvedValue([]) },
});

const makeService = (tx: Tx) => {
  const prisma = {
    $transaction: vi.fn(async (fn: (tx: Tx) => Promise<void>) => fn(tx)),
  };
  // The service only touches prisma.$transaction; the tx shape above covers
  // every model the backfill reads/writes.
  return new BackfillService(prisma as never);
};

describe('BackfillService — ragSettings.mediaProviders migration', () => {
  let tx: Tx;

  beforeEach(() => {
    tx = makeTx();
  });

  it('migrates blob entries to MediaProviderConfig and strips the blob key', async () => {
    tx.aISystemSettings.findFirst.mockResolvedValue({
      id: 'settings-1',
      ragSettings: JSON.stringify({
        someRagKey: { keep: true },
        mediaProviders: {
          openai: { enabled: true, operations: ['image'], c2paAvailable: false },
        },
      }),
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

    // Step 7: the blob key is removed, other rag settings are preserved.
    expect(tx.aISystemSettings.updateMany).toHaveBeenCalledTimes(1);
    const updateArg = tx.aISystemSettings.updateMany.mock.calls[0][0];
    expect(updateArg.where).toEqual({ id: 'settings-1' });
    const rewritten = JSON.parse(updateArg.data.ragSettings);
    expect(rewritten.mediaProviders).toBeUndefined();
    expect(rewritten.someRagKey).toEqual({ keep: true });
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
    tx.aISystemSettings.findFirst.mockResolvedValue({
      id: 'settings-1',
      budgetSettings: JSON.stringify({
        monthlyCap: 500,
        perOrgCaps: {
          'org-1': { monthly: 20, daily: 2, alertThresholdPct: 80 },
          'org-2': { monthly: 5, alertThresholdPct: 0.5 },
        },
      }),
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
    const rewritten = JSON.parse(updateArg.data.budgetSettings);
    expect(rewritten.perOrgCaps).toBeUndefined();
    expect(rewritten.monthlyCap).toBe(500);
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

describe('BackfillService — Pinterest pin click rate percent migration', () => {
  const cutoff = new Date('2026-12-12T12:00:00Z');
  const before = new Date('2026-12-01T00:00:00Z');
  const after = new Date('2026-12-12T13:00:00Z');

  const makeLedger = (applied = false) => ({
    wasApplied: vi.fn().mockResolvedValue(applied),
    markApplied: vi.fn().mockResolvedValue(undefined),
  });

  const runBackfill = (tx: Tx, ledger = makeLedger()) => {
    const prisma = {
      $transaction: vi.fn(async (fn: (t: Tx) => Promise<void>) => fn(tx)),
    };
    return new BackfillService(prisma as never, ledger as never).backfill();
  };

  it('multiplies legacy rows by 100, including a weekly flow sum above 1', async () => {
    const tx = makeTx();
    tx.$queryRaw.mockResolvedValue([{ now: cutoff }]);
    tx.analyticsSnapshot.findMany.mockResolvedValue([
      { id: 'daily', value: 0.15, createdAt: before },
      { id: 'weekly', value: 1.05, createdAt: before },
    ]);
    tx.postAnalyticsSnapshot.findMany.mockResolvedValue([
      { id: 'post', value: 0.2, createdAt: before },
    ]);
    tx.analyticsAnomaly.findMany.mockResolvedValue([
      { id: 'anomaly', value: 0.15, baseline: 0.1, createdAt: before },
    ]);
    tx.analyticsAlertRule.findMany.mockResolvedValue([
      { id: 'gte-rule', comparator: 'gte', threshold: 0.1, updatedAt: before },
      {
        id: 'change-rule',
        comparator: 'change_pct',
        threshold: 30,
        updatedAt: before,
      },
    ]);

    await runBackfill(tx);

    expect(tx.analyticsSnapshot.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'daily' }), data: { value: 15 } }),
    );
    expect(tx.analyticsSnapshot.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'weekly' }), data: { value: 105 } }),
    );
    expect(tx.postAnalyticsSnapshot.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'post' }), data: { value: 20 } }),
    );
    expect(tx.analyticsAnomaly.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'anomaly' }),
        data: { value: 15, baseline: 10 },
      }),
    );
    expect(tx.analyticsAlertRule.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'gte-rule' }),
        data: { threshold: 10 },
      }),
    );
    // change_pct thresholds are week-over-week percentages, not metric units.
    expect(tx.analyticsAlertRule.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'change-rule' }) }),
    );
  });

  it('leaves a corrected row written after the cutoff untouched', async () => {
    const tx = makeTx();
    tx.$queryRaw.mockResolvedValue([{ now: cutoff }]);
    tx.analyticsSnapshot.findMany.mockResolvedValue([
      { id: 'new-daily', value: 0.45, createdAt: after },
    ]);
    tx.postAnalyticsSnapshot.findMany.mockResolvedValue([
      { id: 'new-post', value: 0.45, createdAt: after },
    ]);
    tx.analyticsAnomaly.findMany.mockResolvedValue([
      { id: 'new-anomaly', value: 0.45, baseline: 0.4, createdAt: after },
    ]);
    tx.analyticsAlertRule.findMany.mockResolvedValue([
      { id: 'new-rule', comparator: 'gte', threshold: 0.45, updatedAt: after },
    ]);

    await runBackfill(tx);

    expect(tx.analyticsSnapshot.updateMany).not.toHaveBeenCalled();
    expect(tx.postAnalyticsSnapshot.updateMany).not.toHaveBeenCalled();
    expect(tx.analyticsAnomaly.updateMany).not.toHaveBeenCalled();
    expect(tx.analyticsAlertRule.updateMany).not.toHaveBeenCalled();
  });

  it('writes the ledger marker in the same transaction so a second run is a no-op', async () => {
    const tx = makeTx();
    const ledger = makeLedger();

    await runBackfill(tx, ledger);

    expect(tx.migrationLedger.create).toHaveBeenCalledWith({
      data: { key: 'backfill:Pinterest pin click rate percent' },
    });
    expect(ledger.markApplied).not.toHaveBeenCalledWith(
      'backfill:Pinterest pin click rate percent',
    );

    tx.analyticsSnapshot.findMany.mockClear();
    ledger.wasApplied.mockResolvedValue(true);
    await runBackfill(tx, ledger);
    expect(tx.analyticsSnapshot.findMany).not.toHaveBeenCalled();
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
    findMany: vi.fn().mockResolvedValue(rows),
    update: vi.fn().mockResolvedValue({}),
  });

  // A tx carrying every delegate the step touches (all empty), overridable per test.
  const makeReencryptTx = (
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

  const runStep = (tx: Record<string, unknown>) => {
    const prisma = {
      $transaction: vi.fn(async (fn: (t: unknown) => Promise<void>) => fn(tx)),
    };
    const service = new BackfillService(prisma as never);
    return (service as any).reencryptLegacySecrets(tx);
  };

  it('scans only non-v2:, non-empty values (v2: rows are filtered out in the query)', async () => {
    const delegate = makeDelegate([]);
    const tx = { integration: delegate };
    // Only the models present on the tx are exercised here; call the column
    // helper directly to assert the filter shape for one column.
    const service = new BackfillService({} as never);
    await (service as any)._reencryptColumn(tx, 'integration', 'token', true);

    const where = delegate.findMany.mock.calls[0][0].where;
    expect(where.AND).toEqual([
      { token: { not: '' } },
      { NOT: { token: { startsWith: 'v2:' } } },
    ]);
    expect(delegate.update).not.toHaveBeenCalled();
  });

  it('rewrites a legacy CBC ciphertext to v2: GCM', async () => {
    const delegate = makeDelegate([
      { id: 'int-1', token: encryptLegacyCbc('secret-token') },
    ]);
    await runStep(makeReencryptTx({ integration: delegate }));

    expect(delegate.update).toHaveBeenCalledTimes(1);
    const update = delegate.update.mock.calls[0][0];
    expect(update.where).toEqual({ id: 'int-1' });
    expect(update.data.token.startsWith('v2:')).toBe(true);
    expect(AuthService.fixedDecryption(update.data.token)).toBe('secret-token');
  });

  it('treats an undecryptable Integration.token as legacy plaintext and encrypts it as-is', async () => {
    const delegate = makeDelegate([{ id: 'int-2', token: 'plain-raw-token' }]);
    await runStep(makeReencryptTx({ integration: delegate }));

    expect(delegate.update).toHaveBeenCalledTimes(1);
    const update = delegate.update.mock.calls[0][0];
    expect(AuthService.fixedDecryption(update.data.token)).toBe('plain-raw-token');
  });

  it('treats an undecryptable additionalConfig blob as legacy plaintext JSON', async () => {
    const blob = JSON.stringify({ botToken: 'discord-bot-token' });
    const delegate = makeDelegate([{ id: 'cfg-1', additionalConfig: blob }]);
    await runStep(makeReencryptTx({ orgProviderConfiguration: delegate }));

    expect(delegate.update).toHaveBeenCalledTimes(1);
    const update = delegate.update.mock.calls[0][0];
    expect(AuthService.fixedDecryption(update.data.additionalConfig)).toBe(blob);
  });

  it('leaves undecryptable values untouched on columns without a plaintext fallback', async () => {
    const delegate = makeDelegate([
      { id: 'spc-1', credentials: 'not-cbc-not-plaintext!!' },
    ]);
    await runStep(makeReencryptTx({ storageProviderConfig: delegate }));

    expect(delegate.update).not.toHaveBeenCalled();
  });

  it('does not treat plaintext UsedCodes.code as an encrypted secret', async () => {
    // Lifetime redemption stores the decrypted plaintext code (operations guide:
    // "the plaintext is recorded in UsedCodes"). Scanning it here warned on every
    // redeemed code and could rewrite a CBC-looking code to an unrecognisable v2:.
    const delegate = makeDelegate([{ id: 'code-1', code: 'seed:0' }]);
    await runStep(makeReencryptTx({ usedCodes: delegate }));

    expect(delegate.findMany).not.toHaveBeenCalled();
    expect(delegate.update).not.toHaveBeenCalled();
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

    await makeService(tx).backfill();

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
      $transaction: vi.fn(async (fn: (t: Tx) => Promise<void>) => fn(tx)),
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
      $transaction: vi.fn(async (fn: (tx: Tx) => Promise<void>) => fn(tx)),
      organization: {
        findMany: vi.fn().mockResolvedValue([
          { id: 'org-1' },
          { id: 'org-2' },
        ]),
      },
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
