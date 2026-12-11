import { describe, it, expect, vi, beforeEach } from 'vitest';
import crypto from 'crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackfillService } from './backfill.service';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { accountFingerprint } from '@postmill-ai/nestjs-libraries/utils/account-fingerprint';

const TEST_JWT_SECRET = 'test-jwt-secret-for-backfill-fingerprints';

// Real crypto: stored credentials are `v2:` GCM blobs, as in production.
const encryptCredentials = (credentials: Record<string, string>) => {
  process.env.JWT_SECRET = TEST_JWT_SECRET;
  return AuthService.fixedEncryption(JSON.stringify(credentials));
};

type Tx = {
  appRole: { findMany: ReturnType<typeof vi.fn> };
  userOrganization: {
    groupBy: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
  };
  aIBrandProfile: { updateMany: ReturnType<typeof vi.fn> };
  storageProviderConfig: {
    findMany: ReturnType<typeof vi.fn>;
    findFirst: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
  };
  orgShortLinkConfig: {
    findMany: ReturnType<typeof vi.fn>;
    findFirst: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
  };
  aISystemSettings: {
    findFirst: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
  };
  aIOrgProviderConfig: { findMany: ReturnType<typeof vi.fn> };
  mediaProviderConfig: { upsert: ReturnType<typeof vi.fn>; findMany: ReturnType<typeof vi.fn> };
  orgDefaultModel: { updateMany: ReturnType<typeof vi.fn> };
  organization: { updateMany: ReturnType<typeof vi.fn> };
  // legacy secret re-encryption targets not already listed above
  // (findMany returns [] = nothing to rewrite)
  integration: { findMany: ReturnType<typeof vi.fn> };
  orgProviderConfiguration: { findMany: ReturnType<typeof vi.fn> };
  contentPackConfig: { findMany: ReturnType<typeof vi.fn> };
  orgVpnConfig: { findMany: ReturnType<typeof vi.fn> };
  authProviderConfig: { findMany: ReturnType<typeof vi.fn> };
  usedCodes: { findMany: ReturnType<typeof vi.fn> };
};

const makeTx = (): Tx => ({
  appRole: { findMany: vi.fn().mockResolvedValue([]) },
  userOrganization: {
    groupBy: vi.fn().mockResolvedValue([]),
    findMany: vi.fn().mockResolvedValue([]),
    updateMany: vi.fn(),
  },
  aIBrandProfile: { updateMany: vi.fn() },
  storageProviderConfig: {
    findMany: vi.fn().mockResolvedValue([]),
    findFirst: vi.fn().mockResolvedValue(null),
    updateMany: vi.fn(),
  },
  orgShortLinkConfig: {
    findMany: vi.fn().mockResolvedValue([]),
    findFirst: vi.fn().mockResolvedValue(null),
    updateMany: vi.fn(),
  },
  aISystemSettings: {
    findFirst: vi.fn().mockResolvedValue(null),
    findMany: vi.fn().mockResolvedValue([]),
    update: vi.fn(),
  },
  aIOrgProviderConfig: { findMany: vi.fn().mockResolvedValue([]) },
  mediaProviderConfig: { upsert: vi.fn(), findMany: vi.fn().mockResolvedValue([]) },
  orgDefaultModel: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
  organization: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
  integration: { findMany: vi.fn().mockResolvedValue([]) },
  orgProviderConfiguration: { findMany: vi.fn().mockResolvedValue([]) },
  contentPackConfig: { findMany: vi.fn().mockResolvedValue([]) },
  orgVpnConfig: { findMany: vi.fn().mockResolvedValue([]) },
  authProviderConfig: { findMany: vi.fn().mockResolvedValue([]) },
  usedCodes: { findMany: vi.fn().mockResolvedValue([]) },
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
    expect(tx.aISystemSettings.update).toHaveBeenCalledTimes(1);
    const updateArg = tx.aISystemSettings.update.mock.calls[0][0];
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
    expect(tx.aISystemSettings.update).not.toHaveBeenCalled();
  });

  it('is a no-op when there are no AI system settings', async () => {
    await makeService(tx).backfill();
    expect(tx.mediaProviderConfig.upsert).not.toHaveBeenCalled();
    expect(tx.aISystemSettings.update).not.toHaveBeenCalled();
  });

  it('ignores unparseable ragSettings without touching the row', async () => {
    tx.aISystemSettings.findFirst.mockResolvedValue({
      id: 'settings-1',
      ragSettings: 'not-json',
    });

    await makeService(tx).backfill();

    expect(tx.mediaProviderConfig.upsert).not.toHaveBeenCalled();
    expect(tx.aISystemSettings.update).not.toHaveBeenCalled();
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

    const updateArg = tx.aISystemSettings.update.mock.calls.find(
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
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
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
    usedCodes: makeDelegate([]),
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
    expect(delegate.updateMany).not.toHaveBeenCalled();
  });

  it('rewrites a legacy CBC ciphertext to v2: GCM', async () => {
    const ciphertext = encryptLegacyCbc('secret-token');
    const delegate = makeDelegate([{ id: 'int-1', token: ciphertext }]);
    await runStep(makeReencryptTx({ integration: delegate }));

    expect(delegate.updateMany).toHaveBeenCalledTimes(1);
    const update = delegate.updateMany.mock.calls[0][0];
    // Compare-and-set on the value that was read.
    expect(update.where).toEqual({ id: 'int-1', token: ciphertext });
    expect(update.data.token.startsWith('v2:')).toBe(true);
    expect(AuthService.fixedDecryption(update.data.token)).toBe('secret-token');
  });

  it('skips the write and keeps the newer value when the row changed after the read', async () => {
    const ciphertext = encryptLegacyCbc('stale-token');
    const delegate = makeDelegate([{ id: 'int-4', token: ciphertext }]);
    // Between the scan and the write a token refresh replaced the value with
    // v2: ciphertext, so the compare-and-set predicate matches no row.
    delegate.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      runStep(makeReencryptTx({ integration: delegate })),
    ).resolves.toBeUndefined();
    expect(delegate.updateMany).toHaveBeenCalledWith({
      where: { id: 'int-4', token: ciphertext },
      data: { token: expect.stringMatching(/^v2:/) },
    });
  });

  it('treats an undecryptable Integration.token as legacy plaintext and encrypts it as-is', async () => {
    const delegate = makeDelegate([{ id: 'int-2', token: 'plain-raw-token' }]);
    await runStep(makeReencryptTx({ integration: delegate }));

    expect(delegate.updateMany).toHaveBeenCalledTimes(1);
    const update = delegate.updateMany.mock.calls[0][0];
    expect(AuthService.fixedDecryption(update.data.token)).toBe('plain-raw-token');
  });

  it('treats an undecryptable additionalConfig blob as legacy plaintext JSON', async () => {
    const blob = JSON.stringify({ botToken: 'discord-bot-token' });
    const delegate = makeDelegate([{ id: 'cfg-1', additionalConfig: blob }]);
    await runStep(makeReencryptTx({ orgProviderConfiguration: delegate }));

    expect(delegate.updateMany).toHaveBeenCalledTimes(1);
    const update = delegate.updateMany.mock.calls[0][0];
    expect(AuthService.fixedDecryption(update.data.additionalConfig)).toBe(blob);
  });

  it('leaves undecryptable values untouched on columns without a plaintext fallback', async () => {
    const delegate = makeDelegate([
      { id: 'spc-1', credentials: 'not-cbc-not-plaintext!!' },
    ]);
    await runStep(makeReencryptTx({ storageProviderConfig: delegate }));

    expect(delegate.updateMany).not.toHaveBeenCalled();
  });

  it('tolerates a row that vanished before the write (updateMany, not update)', async () => {
    const ciphertext = encryptLegacyCbc('vanished');
    const delegate = makeDelegate([{ id: 'int-3', token: ciphertext }]);
    delegate.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      runStep(makeReencryptTx({ integration: delegate })),
    ).resolves.toBeUndefined();
    expect(delegate.updateMany).toHaveBeenCalledWith({
      where: { id: 'int-3', token: ciphertext },
      data: { token: expect.stringMatching(/^v2:/) },
    });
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

describe('BackfillService — reconciliation writes use compare-and-set', () => {
  let tx: Tx;

  beforeEach(() => {
    tx = makeTx();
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
    const config = (id: string) => ({
      id,
      organizationId: 'org-1',
      type: 's3',
      region: 'us-east-1',
      bucket: 'bucket',
      endpoint: null,
      credentials: encryptCredentials({ accessKeyId: 'AKIA-test' }),
    });
    const tx = {
      storageProviderConfig: {
        findMany: vi.fn().mockResolvedValue([config('s-1'), config('s-2')]),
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
      data: { accountFingerprint: accountFingerprint('s3', 'AKIA-test') },
    });
  });

  it('keeps naming later short-link configs after one is gone', async () => {
    const config = (id: string) => ({
      id,
      name: null,
      identifier: 'bitly',
      accountFingerprint: 'already-set',
    });
    const tx = {
      orgShortLinkConfig: {
        findMany: vi.fn().mockResolvedValue([config('l-1'), config('l-2')]),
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
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([
        { id: 'f-1', metadata: JSON.stringify({ a: 1 }) },
        { id: 'f-2', metadata: JSON.stringify({ b: 2 }) },
      ]),
      file: { updateMany: firstRowGone() },
    };

    const service = new BackfillService({} as never);
    await expect(
      (service as any).backfillFileMetadataJson(tx),
    ).resolves.toBeUndefined();
    expect(tx.file.updateMany).toHaveBeenNthCalledWith(2, {
      where: { id: 'f-2' },
      data: { metadata: { b: 2 } },
    });
  });
});

describe('BackfillService — file row backfills tolerate vanished rows', () => {
  it('uses updateMany for double-encoded file metadata', async () => {
    const file = { updateMany: vi.fn().mockResolvedValue({ count: 0 }) };
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([
        { id: 'file-1', metadata: JSON.stringify({ mimeType: 'image/png' }) },
      ]),
      file,
    };

    const service = new BackfillService({} as never);
    await expect(
      (service as any).backfillFileMetadataJson(tx),
    ).resolves.toBeUndefined();
    expect(file.updateMany).toHaveBeenCalledWith({
      where: { id: 'file-1' },
      data: { metadata: { mimeType: 'image/png' } },
    });
  });

  it('uses updateMany for zero-size file rows', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kan824-'));
    try {
      const path = join(dir, 'f.bin');
      await writeFile(path, Buffer.alloc(7));
      const file = {
        findMany: vi.fn().mockResolvedValue([
          { id: 'file-1', path, metadata: { mimeType: 'application/octet-stream' } },
        ]),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      };

      const service = new BackfillService({} as never);
      await expect(
        (service as any).backfillFileSize({ file }),
      ).resolves.toBeUndefined();
      expect(file.updateMany).toHaveBeenCalledWith({
        where: { id: 'file-1', deletedAt: null },
        data: {
          fileSize: 7,
          metadata: { mimeType: 'application/octet-stream', fileSize: 7 },
        },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
