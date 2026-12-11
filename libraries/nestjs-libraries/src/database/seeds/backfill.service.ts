import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { MigrationLedgerRepository } from '@postmill-ai/nestjs-libraries/database/prisma/migration-ledger/migration-ledger.repository';
import { DefaultsSeedService } from '@postmill-ai/nestjs-libraries/ai/defaults/defaults-seed.service';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { decryptLegacyCbc } from '@postmill-ai/nestjs-libraries/database/seeds/legacy-cbc.crypto';
import { stat } from 'node:fs/promises';
import { safeFetch } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';

// Rows are read in bounded pages so a large pre-v1.0 deployment does not load
// every candidate into memory at once. Each row's write is its own short
// statement, so work completed before a crash/boot timeout is never redone.
const BACKFILL_BATCH_SIZE = 100;

function deriveFingerprint(data: (string | null | undefined)[]): string {
  const hash = createHash('sha1');
  for (const part of data) {
    if (part) hash.update(part);
  }
  return hash.digest('hex').substring(0, 16);
}

@Injectable()
export class BackfillService {
  private readonly _logger = new Logger(BackfillService.name);

  constructor(
    private prisma: PrismaService,
    private _ledger: MigrationLedgerRepository,
    private _defaultsSeed?: DefaultsSeedService,
  ) {}

  async backfill() {
    // Each step runs in its OWN transaction. Backfill steps are phase-dependent and
    // idempotent — a column/table a step touches may not exist yet (pre-expand) or
    // anymore (post-contract). Postgres aborts the ENTIRE transaction on any errored
    // statement, so a single shared $transaction let one expected failure (e.g. a
    // column that is not present yet in the current deploy phase) cascade 25P02 into
    // every later step — silently skipping the RBAC role backfill and the rest.
    // Per-step isolation keeps an expected/edge failure in one from poisoning the others.
    // Reconciliation scans (oneTime = false, default): they re-scan `where: { …: null }`
    // every boot because new rows with null values can be created later (e.g. a new
    // membership with roleId: null). Marking them "applied" would permanently break self-heal.
    await this._runStep('user-organization roles', (tx) =>
      this.backfillUserOrganizationRoles(tx),
    );
    await this._runStep('AI brand profiles', (tx) =>
      this.backfillAIBrandProfiles(tx),
    );
    await this._runStep('storage provider fingerprints', (tx) =>
      this.backfillStorageProviderFingerprints(tx),
    );
    await this._runStep('short-link configs', (tx) =>
      this.backfillShortLinkConfigs(tx),
    );

    // One-time data migrations (oneTime = true): ledger-gated so they run once.
    // RAG media providers self-disables by stripping its blob, but ledger-gate it too so a
    // re-add of the blob doesn't silently re-run the migration.
    await this._runStep(
      'RAG media providers',
      (tx) => this.migrateRagSettingsMediaProviders(tx),
      true,
    );
    await this._runStep(
      'AI/media default models',
      () => this.backfillDefaultModels(),
      true,
    );
    await this._runStep(
      'fal Kling default models',
      (tx) => this.backfillFalKlingDefaultModels(tx),
      true,
    );
    await this._runStep(
      'file metadata JSON object',
      (tx) => this.backfillFileMetadataJson(tx),
      true,
    );
    // These two steps do per-row FS/network (file size) and crypto work (secret
    // re-encryption). Running them inside Prisma's interactive transaction would
    // hit its 5 s default timeout on any non-trivial deployment, so they run
    // outside one: values are gathered first and each row is written through a
    // short updateMany. Rows already rewritten no longer match the step's query,
    // so a crash/restart resumes where the previous boot stopped.
    await this._runOneTimeStepOutsideTransaction('file size zero rows', () =>
      this.backfillFileSize(),
    );
    await this._runStep(
      'org AI budget caps',
      (tx) => this.migrateOrgBudgetCaps(tx),
      true,
    );
    // v1.0.0 cut-over guard: must be the LAST one-time step so every other
    // migration has run before values are rewritten to their final format.
    await this._runOneTimeStepOutsideTransaction(
      'legacy secret re-encryption',
      () => this.reencryptLegacySecrets(),
    );
  }

  // v1.0.0 cut-over guard: AuthService.fixedDecryption is GCM-only now — any
  // value still stored as legacy AES-CBC (or as a plaintext pass-through, for
  // the columns whose old read path passed non-v2: values through raw) becomes
  // unreadable. Rewrite every encrypted column to `v2:` GCM once, per row, only
  // where the value does not already start with 'v2:'. Prod was audited clean
  // (zero non-v2: values); this protects other/self-hosted deployments.
  // Ledger-gated one-time: post-cut-over writes are always v2:, so a re-run
  // would find nothing. Delete this step (and legacy-cbc.crypto.ts) once every
  // supported deployment has booted v1.0.0.
  private async reencryptLegacySecrets(db: PrismaService = this.prisma) {
    // [model delegate, column, plaintextFallback]
    // plaintextFallback: a value that fails CBC decryption is legacy PLAINTEXT
    // (the old read path passed it through raw) — encrypt it as-is. For every
    // other column an undecryptable value is logged and left untouched.
    const targets: Array<[string, string, boolean]> = [
      ['integration', 'token', true],
      ['integration', 'refreshToken', true],
      ['integration', 'customInstanceDetails', false],
      ['orgProviderConfiguration', 'clientId', false],
      ['orgProviderConfiguration', 'clientSecret', false],
      // Whole-blob: a non-decryptable value is legacy plaintext JSON.
      ['orgProviderConfiguration', 'additionalConfig', true],
      ['aIOrgProviderConfig', 'credentials', false],
      ['aISystemSettings', 'secretSettings', false],
      ['storageProviderConfig', 'credentials', false],
      ['orgShortLinkConfig', 'credentials', false],
      ['orgShortLinkConfig', 'extraConfig', false],
      ['mediaProviderConfig', 'credentials', false],
      ['contentPackConfig', 'credentials', false],
      ['orgVpnConfig', 'credentials', false],
      ['authProviderConfig', 'clientId', false],
      ['authProviderConfig', 'clientSecret', false],
      // Lifetime-deal codes (CodesService / PaymentsService.lifetimeDeal).
      ['usedCodes', 'code', false],
    ];

    for (const [model, column, plaintextFallback] of targets) {
      await this._reencryptColumn(db, model, column, plaintextFallback);
    }
  }

  private async _reencryptColumn(
    db: PrismaService,
    model: string,
    column: string,
    plaintextFallback: boolean,
  ) {
    const delegate = (db as any)[model];
    // NOTE: no `{ [column]: { not: null } }` clause — Prisma rejects `not: null`
    // on NON-nullable String fields (Integration.token, UsedCodes.code), and the
    // typeof guard below already skips null values for the nullable columns.
    let cursor: string | undefined;
    let rewritten = 0;
    let undecryptable = 0;
    let scanned = 0;

    for (;;) {
      const rows: Array<{ id: string; [key: string]: unknown }> =
        await delegate.findMany({
          where: {
            AND: [
              { [column]: { not: '' } },
              { NOT: { [column]: { startsWith: 'v2:' } } },
              ...(cursor ? [{ id: { gt: cursor } }] : []),
            ],
          },
          select: { id: true, [column]: true },
          orderBy: { id: 'asc' },
          take: BACKFILL_BATCH_SIZE,
        });
      if (rows.length === 0) break;
      scanned += rows.length;

      for (const row of rows) {
        const value = row[column];
        if (typeof value !== 'string' || !value) continue;
        // Decrypt/encrypt outside any transaction: crypto is CPU-bound and can
        // exceed Prisma's interactive-transaction timeout on large deployments.
        let plaintext: string | null = null;
        try {
          plaintext = decryptLegacyCbc(value);
        } catch {
          if (plaintextFallback) {
            plaintext = value;
          }
        }
        if (plaintext == null) {
          undecryptable++;
          this._logger.warn(
            `legacy secret re-encryption: ${model}.${column} row ${row.id} is not ` +
              `CBC-decryptable — left untouched (manual fix required)`,
          );
          continue;
        }
        // updateMany, not update: a vanished row must not throw P2025 and abort
        // the rest of the step. A row already rewritten no longer matches the
        // next boot's query, so completed work is never redone.
        await delegate.updateMany({
          where: { id: row.id },
          data: { [column]: AuthService.fixedEncryption(plaintext) },
        });
        rewritten++;
      }

      cursor = rows[rows.length - 1].id;
    }

    this._logger.log(
      `legacy secret re-encryption: ${model}.${column} — ${rewritten} rewritten, ` +
        `${undecryptable} undecryptable (${scanned} non-v2: rows scanned)`,
    );
  }

  private async _runStep(
    label: string,
    fn: (tx: Prisma.TransactionClient) => Promise<void>,
    oneTime = false,
  ): Promise<void> {
    const key = `backfill:${label}`;
    if (oneTime && (await this._wasApplied(key))) return;
    try {
      await this.prisma.$transaction(fn);
      // Only mark applied AFTER the transaction succeeds — a step that throws on a
      // not-yet-present column must retry on the next boot.
      if (oneTime) await this._markApplied(key);
    } catch (e) {
      this._logSkipped(label, e);
    }
  }

  /**
   * One-time steps that perform slow per-row work (FS/network, crypto) must not
   * run inside Prisma's interactive transaction: its default 5 s timeout would
   * abort the step with P2028 and it would rerun from scratch on every boot.
   * The callback gathers values and writes each row with its own short statement;
   * because it writes only rows still in the legacy state, a partial run resumes
   * rather than redoing completed work.
   */
  private async _runOneTimeStepOutsideTransaction(
    label: string,
    fn: () => Promise<void>,
  ): Promise<void> {
    const key = `backfill:${label}`;
    if (await this._wasApplied(key)) return;
    try {
      await fn();
      await this._markApplied(key);
    } catch (e) {
      this._logSkipped(label, e);
    }
  }

  private async _wasApplied(key: string): Promise<boolean> {
    try {
      return await this._ledger.wasApplied(key);
    } catch {
      // MigrationLedger table may not exist yet — treat as "not applied, proceed".
      // Never let a missing ledger table silently skip a backfill.
      return false;
    }
  }

  private async _markApplied(key: string): Promise<void> {
    try {
      await this._ledger.markApplied(key);
    } catch {
      // Ledger write failure must not fail the boot; the step simply re-runs next time.
    }
  }

  private _logSkipped(label: string, e: unknown): void {
    this._logger.warn(
      `Backfill step "${label}" skipped: ${
        (e as Error).message.split('\n')[0]
      }`,
    );
  }

  private async backfillUserOrganizationRoles(tx: Prisma.TransactionClient) {
    const appRoles = await tx.appRole.findMany({
      where: { organizationId: null, isSystem: true },
    });
    const appRoleByKey = new Map<string, string>(appRoles.map((r: { key: string; id: string }) => [r.key, r.id]));

    const ownerRoleId = appRoleByKey.get('owner');
    const memberRoleId = appRoleByKey.get('member');
    if (!ownerRoleId || !memberRoleId) return;

    const orgIds = (
      await tx.userOrganization.groupBy({
        by: ['organizationId'],
        where: { roleId: null },
      })
    ).map((r: { organizationId: string }) => r.organizationId);

    for (const orgId of orgIds) {
      const memberships = await tx.userOrganization.findMany({
        where: { organizationId: orgId },
        orderBy: { createdAt: 'asc' },
      });

      const earliestId = memberships[0]?.id;

      for (const m of memberships) {
        if (m.roleId) continue;

        const roleId = m.id === earliestId ? ownerRoleId : memberRoleId;
        await tx.userOrganization.update({
          where: { id: m.id },
          data: { roleId },
        });
      }
    }
  }

  private async backfillAIBrandProfiles(tx: Prisma.TransactionClient) {
    await tx.aIBrandProfile.updateMany({
      where: { name: null },
      data: { name: 'Default', isDefault: true },
    });
  }

  private async backfillStorageProviderFingerprints(tx: Prisma.TransactionClient) {
    const configs = await tx.storageProviderConfig.findMany({
      where: { accountFingerprint: null },
    });

    for (const config of configs) {
      const fp = deriveFingerprint([
        config.type,
        config.region,
        config.bucket,
        config.endpoint,
        config.credentials,
      ]);

      await tx.storageProviderConfig.update({
        where: { id: config.id },
        data: { accountFingerprint: fp },
      });
    }
  }

  private async backfillShortLinkConfigs(tx: Prisma.TransactionClient) {
    const configs = await tx.orgShortLinkConfig.findMany({
      where: { OR: [{ name: null }, { accountFingerprint: null }] },
    });

    for (const config of configs) {
      const updates: { name?: string; accountFingerprint?: string } = {};

      if (config.name === null) {
        updates.name = config.identifier;
      }

      if (config.accountFingerprint === null) {
        updates.accountFingerprint = deriveFingerprint([
          config.identifier,
          config.credentials,
        ]);
      }

      if (Object.keys(updates).length > 0) {
        await tx.orgShortLinkConfig.update({
          where: { id: config.id },
          data: updates,
        });
      }
    }
  }

  private async backfillDefaultModels() {
    if (!this._defaultsSeed) {
      this._logger.warn('DefaultsSeedService not available; skipping default-model backfill');
      return;
    }
    const orgs = await this.prisma.organization.findMany({
      select: { id: true },
    });
    for (const org of orgs) {
      try {
        await this._defaultsSeed.seedUnset(org.id);
      } catch (err) {
        this._logger.warn(
          `Default-model backfill failed for org ${org.id}: ${(err as Error).message}`,
        );
      }
    }
  }

  private async backfillFalKlingDefaultModels(tx: Prisma.TransactionClient) {
    for (const operation of ['text-to-video', 'image-to-video']) {
      for (const legacyModel of [
        `fal-ai/kling-video/v1.6/standard/${operation}`,
        `fal-ai/kling-video/v1.6/pro/${operation}`,
        `fal-ai/kling-video/v2/master/${operation}`,
      ]) {
        await tx.orgDefaultModel.updateMany({
          where: { domain: 'media', providerId: 'fal', model: legacyModel },
          data: { model: `fal-ai/kling-video/v2.5-turbo/pro/${operation}` },
        });
      }
    }
  }

  private async migrateRagSettingsMediaProviders(tx: Prisma.TransactionClient) {
    const aiSettings = await tx.aISystemSettings.findFirst();

    if (!aiSettings?.ragSettings) return;

    let ragData: Record<string, unknown>;
    let mediaProviders: Record<string, { enabled?: boolean; operations?: string[]; c2paAvailable?: boolean }>;
    try {
      ragData = JSON.parse(aiSettings.ragSettings);
      mediaProviders = ragData?.mediaProviders as typeof mediaProviders;
    } catch {
      return;
    }

    if (!mediaProviders || typeof mediaProviders !== 'object' || Object.keys(mediaProviders).length === 0) return;

    const orgs = await tx.aIOrgProviderConfig.findMany({
      select: { organizationId: true },
      distinct: ['organizationId'],
    });

    for (const org of orgs) {
      for (const [identifier, mp] of Object.entries(mediaProviders)) {
        if (!mp || typeof mp !== 'object') continue;

        const extraConfig = JSON.stringify({
          operations: mp.operations ?? [],
          c2paAvailable: mp.c2paAvailable ?? false,
        });

        await tx.mediaProviderConfig.upsert({
          where: {
            organizationId_identifier_version: {
              organizationId: org.organizationId,
              identifier,
              version: 'v1',
            },
          },
          update: {
            enabled: mp.enabled ?? false,
            extraConfig,
          },
          create: {
            organizationId: org.organizationId,
            identifier,
            version: 'v1',
            enabled: mp.enabled ?? false,
            extraConfig,
          },
        });
      }
    }

    // Step 7: the blob is fully migrated to MediaProviderConfig rows — strip
    // it from ragSettings so nothing can read stale media-provider state.
    // Compare-and-set on the value we read: a settings save that lands while
    // this step runs must not be overwritten with the migrated copy of the old
    // blob. The predicate matches nothing when the blob changed, so the newer
    // value is kept. The step is ledger-gated and is not retried. A leftover
    // mediaProviders key is inert, because no code uses it any more.
    const { mediaProviders: _migrated, ...remainingRag } = ragData;
    await tx.aISystemSettings.updateMany({
      where: { id: aiSettings.id, ragSettings: aiSettings.ragSettings },
      data: { ragSettings: JSON.stringify(remainingRag) },
    });
  }

  /**
   * Move the org-wide AI budget ceiling out of the global AISystemSettings
   * `budgetSettings.perOrgCaps[orgId]` JSON slice onto the Organization columns
   * (`aiBudgetMonthlyCap` / `aiBudgetDailyCap` / `aiBudgetAlertThresholdPct`).
   * Only orgs whose three columns are all still null are written, so a cap saved
   * through the new endpoint after deploy is never overwritten; `updateMany`
   * tolerates ids that no longer exist. Legacy percent-style thresholds (80)
   * are normalized to the 0–1 contract. The slice is stripped afterwards so no
   * reader can see stale state.
   */
  private async migrateOrgBudgetCaps(tx: Prisma.TransactionClient) {
    const aiSettings = await tx.aISystemSettings.findFirst();
    if (!aiSettings?.budgetSettings) return;

    let budget: Record<string, unknown>;
    try {
      budget = JSON.parse(aiSettings.budgetSettings);
    } catch {
      return;
    }
    const perOrgCaps = budget?.perOrgCaps as
      | Record<string, { monthly?: number | null; daily?: number | null; alertThresholdPct?: number | null }>
      | undefined;
    if (!perOrgCaps || typeof perOrgCaps !== 'object') return;

    const num = (v: unknown): number | null =>
      typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;

    for (const [orgId, slice] of Object.entries(perOrgCaps)) {
      if (!slice || typeof slice !== 'object') continue;
      const threshold = num(slice.alertThresholdPct);
      await tx.organization.updateMany({
        where: {
          id: orgId,
          aiBudgetMonthlyCap: null,
          aiBudgetDailyCap: null,
          aiBudgetAlertThresholdPct: null,
        },
        data: {
          aiBudgetMonthlyCap: num(slice.monthly),
          aiBudgetDailyCap: num(slice.daily),
          aiBudgetAlertThresholdPct: threshold != null && threshold > 1 ? threshold / 100 : threshold,
        },
      });
    }

    // Compare-and-set on the blob we read, like the RAG step above: a budget
    // save that lands while the per-org caps are being copied must not be
    // overwritten with the migrated copy of the old blob.
    const { perOrgCaps: _migrated, ...remaining } = budget;
    await tx.aISystemSettings.updateMany({
      where: { id: aiSettings.id, budgetSettings: aiSettings.budgetSettings },
      data: { budgetSettings: JSON.stringify(remaining) },
    });
  }

  /**
   * Backfill File rows whose `metadata` column was stored as a JSON string
   * literal (legacy double-encoding) and rewrite them as JSON objects.
   */
  private async backfillFileMetadataJson(tx: Prisma.TransactionClient) {
    const rows = await tx.$queryRaw<
      Array<{ id: string; metadata: unknown }>
    >(
      Prisma.sql`
        SELECT id, metadata
        FROM "File"
        WHERE metadata IS NOT NULL
          AND jsonb_typeof(metadata::jsonb) = 'string'
      `,
    );

    for (const row of rows) {
      const raw = row.metadata;
      let parsed: Record<string, unknown> | null = null;
      if (typeof raw === 'string') {
        try {
          parsed = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          this._logger.warn(`Could not parse metadata for file ${row.id}`);
          continue;
        }
      } else if (typeof raw === 'object' && raw !== null) {
        parsed = raw as Record<string, unknown>;
      }

      if (parsed) {
        // Compare-and-set on the value we read: only rewrite the legacy
        // double-encoded metadata while the column still holds it. A concurrent
        // metadata save (design metadata, reclassify) makes the predicate miss
        // and the newer object is kept instead of being replaced by the parse
        // of the stale string.
        await tx.file.updateMany({
          where: {
            id: row.id,
            metadata: { equals: raw as Prisma.InputJsonValue },
          },
          data: { metadata: parsed as Prisma.InputJsonValue },
        });
      }
    }
  }

  /**
   * Backfill File rows with fileSize = 0. For local absolute paths, stat the
   * file. For cloud (https://) paths, issue a HEAD request to read the
   * Content-Length. Skips rows where the size cannot be determined.
   *
   * Runs OUTSIDE an interactive transaction: a single slow HEAD (up to 30 s)
   * would blow Prisma's 5 s transaction limit. Rows are read in pages; each
   * resolved row is written immediately, so a timeout/crash resumes from the
   * rows still at fileSize = 0 instead of redoing completed ones.
   */
  private async backfillFileSize(db: PrismaService = this.prisma) {
    let cursor: string | undefined;

    for (;;) {
      const rows = await db.file.findMany({
        where: {
          fileSize: 0,
          deletedAt: null,
          ...(cursor ? { id: { gt: cursor } } : {}),
        },
        select: { id: true, path: true },
        orderBy: { id: 'asc' },
        take: BACKFILL_BATCH_SIZE,
      });
      if (rows.length === 0) break;

      for (const row of rows) {
        let size = 0;
        try {
          if (row.path.startsWith('/')) {
            const s = await stat(row.path);
            size = s.size;
          } else if (row.path.startsWith('http://') || row.path.startsWith('https://')) {
            const res = await safeFetch(row.path, { method: 'HEAD' });
            // safeFetch does not throw on 4xx/5xx: an error page's length is not
            // the file size, and the ledger gate would never revisit it.
            const len = res.ok ? res.headers.get('content-length') : null;
            if (len) size = parseInt(len, 10);
          }
        } catch (err) {
          this._logger.warn(
            `Could not resolve size for file ${row.id}: ${(err as Error).message}`,
          );
          continue;
        }

        if (size > 0) {
          // The page was read before up to BACKFILL_BATCH_SIZE slow stat/HEAD
          // calls. Re-read the row right before writing so a concurrent metadata
          // save is merged instead of overwritten. If the row is no longer a
          // zero-size live file, someone else already handled it: skip.
          const current = await db.file.findFirst({
            where: { id: row.id, fileSize: 0, deletedAt: null },
            select: { metadata: true },
          });
          if (!current) continue;

          const metadata =
            typeof current.metadata === 'object' && current.metadata !== null
              ? { ...(current.metadata as Record<string, unknown>), fileSize: size }
              : { fileSize: size };
          // The `fileSize: 0` predicate keeps the write compare-and-set: a row
          // rewritten since the page was read is not clobbered.
          await db.file.updateMany({
            where: { id: row.id, fileSize: 0, deletedAt: null },
            data: { fileSize: size, metadata: metadata as Prisma.InputJsonValue },
          });
        }
      }

      cursor = rows[rows.length - 1].id;
    }
  }
}
