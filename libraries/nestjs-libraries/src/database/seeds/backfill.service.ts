import { Injectable, Logger, Optional } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { Prisma, StorageProviderType } from '@prisma/client';
import { PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { MigrationLedgerRepository } from '@postmill-ai/nestjs-libraries/database/prisma/migration-ledger/migration-ledger.repository';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { DefaultsSeedService } from '@postmill-ai/nestjs-libraries/ai/defaults/defaults-seed.service';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { decryptLegacyCbc } from '@postmill-ai/nestjs-libraries/database/seeds/legacy-cbc.crypto';
import { recoverLegacySkoolCookieJson } from '@postmill-ai/nestjs-libraries/integrations/legacy-extension-credentials';
import { accountFingerprint } from '@postmill-ai/nestjs-libraries/utils/account-fingerprint';
import { stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { safeFetch } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';
import {
  generatedPosterUrlFromMetadata,
  originalTiffPathFromMetadata,
  STORAGE_IDENTITY_KEYS_SCHEMA_KEY,
  storageProviderTypeUsesFlatKey,
  storedFileStorageIdentityKeys,
  type StorageConfigIdentityMetadata,
  type StoredStorageIdentityOptions,
  type StoredStorageObjectIdentityOptions,
} from '@postmill-ai/nestjs-libraries/database/prisma/file/storage-object-path';
import {
  TEMPLATE_STORE_HANDLER_UNAVAILABLE_CODE,
  TEMPLATE_STORE_HANDLER_UNAVAILABLE_PREFIX,
} from '@postmill-ai/nestjs-libraries/database/prisma/template-store/template-store.constants';
import {
  inngest,
  isInngestEnabled,
} from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { IStorageAdapter } from '@postmill-ai/nestjs-libraries/upload/upload.interface';
import {
  ConvertedPng,
  convertTiffToPng,
  getTiffPageCount,
} from '@postmill-ai/nestjs-libraries/upload/tiff-conversion';
import { UPLOAD_LIMITS } from '@postmill-ai/nestjs-libraries/upload/upload-limits';
import {
  CappedStreamError,
  readResponseCapped,
} from '@postmill-ai/nestjs-libraries/utils/capped-stream';
import {
  pickPostCounters,
  POST_COUNTER_METRICS,
  MASTODON_FAMILY_PROVIDERS,
} from '@postmill-ai/nestjs-libraries/integrations/social/analytics.metrics';
import { getPlatformStorageConfig } from '@postmill-ai/helpers/storage/platform-storage';
import { createStorageProvenanceResolver } from '@postmill-ai/nestjs-libraries/database/seeds/file-storage-provenance';
import { isPlaceholderLoginEmail } from '@postmill-ai/nestjs-libraries/database/prisma/users/email-verification';

// Providers whose pre-KAN-1136 channel analytics stored a lifetime or
// multi-day range total on a single day. Their stored rows are rebuilt by the
// one-off 90-day backfill below rather than deleted.
const CHANNEL_ATTRIBUTION_BACKFILL_PROVIDERS = [
  'x',
  'instagram',
  'instagram-standalone',
  'threads',
  'tiktok',
];

const TIFF_MEDIA_BATCH_SIZE = 500;
const TIFF_CONVERSION_CONCURRENCY = 4;
// Legacy TIFF rows were documents; cap reads at the image upload limit (50 MB
// by default, overridable via UPLOAD_IMAGE_MAX_BYTES) so a huge scan cannot be
// buffered into memory on every boot.
const TIFF_BACKFILL_MAX_BYTES = UPLOAD_LIMITS.image.maxBytes;
// KAN-2822: deterministic skips (over the cap, multi-page, undecodable) are
// permanently marked so later boots and other instances do not re-download them.
const TIFF_BACKFILL_SKIPPED_KEY = 'tiffBackfillSkipped';
// A compare-and-set repoint can lose to a concurrent save or to another
// worker converting a second inline asset in the same document. Re-read and
// re-apply a bounded number of times before giving the row back for a later boot.
const DESIGN_REPOINT_ATTEMPTS = 5;
const DESIGN_INLINE_SOURCE = 'designer-inline';
const DESIGN_ASSET_SRC_KEYS = ['src', 'originalSrc', 'maskSrc'] as const;

type TiffBackfillRow = {
  id: string;
  path: string;
  thumbnail: string | null;
  name: string;
  originalName: string | null;
  metadata: Prisma.JsonValue | null;
  organizationId: string;
  folderId: string | null;
  storageProviderId: string | null;
  fileSize: number;
};

function isTiffPath(path: string): boolean {
  // Ignore query strings/hash fragments on remote URLs before reading the extension.
  const cleanPath = path.split(/[?#]/, 1)[0];
  const ext = extname(cleanPath).toLowerCase();
  return ext === '.tif' || ext === '.tiff';
}

function metadataRecord(value: Prisma.JsonValue | null): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { ...(parsed as Record<string, unknown>) };
      }
    } catch {
      // A non-JSON string is not a metadata object; replace it below.
    }
    return {};
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {};
}

// The stored bytes become PNG, so the display/download name must say so too
// (`scan.tif` -> `scan.png`), as the store-time conversion names new uploads.
function pngName<T extends string | null>(name: T): T {
  return (name === null ? name : name.replace(/\.tiff?$/i, '.png')) as T;
}

// Best-effort known size from the File row and its metadata. Legacy rows can
// still have fileSize 0 (the size backfill runs later in the boot sequence), so
// a plausible value only skips the read early; the stream below enforces the
// cap on the actual bytes too.
function tiffDeclaredSize(row: TiffBackfillRow): number {
  const metadataSize = metadataRecord(row.metadata).fileSize;
  const fromMetadata =
    typeof metadataSize === 'number' && Number.isFinite(metadataSize)
      ? metadataSize
      : 0;
  const fromRow = Number.isFinite(row.fileSize) ? row.fileSize : 0;
  return Math.max(fromRow, fromMetadata);
}

async function readStoredTiffCapped(
  adapter: IStorageAdapter,
  path: string,
  maxBytes: number,
): Promise<Buffer> {
  const reason = `TIFF exceeds the ${maxBytes}-byte conversion cap`;
  // Stream through the owning adapter so a stale or missing File.fileSize
  // cannot force an unbounded buffer allocation. The readFile fallback keeps
  // lightweight test doubles working and still bounds the returned buffer.
  if (typeof adapter.readFileStream === 'function') {
    const stream = await adapter.readFileStream(path);
    try {
      return await readResponseCapped(
        {
          body: stream,
          arrayBuffer: async () => {
            throw new Error('Expected a stream for stored TIFF read');
          },
        },
        maxBytes,
        reason,
      );
    } catch (err) {
      stream.destroy?.();
      throw err;
    }
  }
  const buffer = await adapter.readFile(path);
  if (buffer.length > maxBytes) {
    throw new CappedStreamError(reason);
  }
  return buffer;
}

// Rows are read in bounded pages so a large pre-v1.0 deployment does not load
// every candidate into memory at once. Each row's write is its own short
// statement, so work completed before a crash/boot timeout is never redone.
const BACKFILL_BATCH_SIZE = 100;
const PIN_CLICK_RATE_LEDGER_KEY = 'backfill:Pinterest pin click rate percent';
const PIN_CLICK_RATE_CUTOFF_KEY = `${PIN_CLICK_RATE_LEDGER_KEY}:cutoff`;
// The four set-based updates scan the analytics tables (no index leads with
// `metric`), so give the one-time conversion a generous interactive timeout.
const PIN_CLICK_RATE_BACKFILL_TIMEOUT_MS = 30 * 60_000;
function isDesignerInlineTiff(row: TiffBackfillRow): boolean {
  const metadata = metadataRecord(row.metadata);
  if (metadata.source !== DESIGN_INLINE_SOURCE) return false;
  const mime = typeof metadata.mime === 'string' ? metadata.mime.toLowerCase() : '';
  return mime.startsWith('image/tiff') || isTiffPath(row.path);
}

/**
 * Repoint the inline-asset sources inside a Designer document from the old
 * stored path to the converted PNG. `fileId` stays the same because the File
 * row is converted in place; only the path changes.
 */
function repointDesignerAssetSources(
  node: unknown,
  oldPath: string,
  newPath: string,
): boolean {
  if (Array.isArray(node)) {
    let changed = false;
    for (const item of node) {
      if (repointDesignerAssetSources(item, oldPath, newPath)) changed = true;
    }
    return changed;
  }
  if (!node || typeof node !== 'object') return false;
  const object = node as Record<string, unknown>;
  let changed = false;
  for (const key of DESIGN_ASSET_SRC_KEYS) {
    if (object[key] === oldPath) {
      object[key] = newPath;
      changed = true;
    }
  }
  for (const value of Object.values(object)) {
    if (repointDesignerAssetSources(value, oldPath, newPath)) changed = true;
  }
  return changed;
}

/**
 * Decrypt a stored credentials blob (`v2:` GCM, or legacy CBC before the
 * re-encryption step has run) and parse it. Returns null when the value is
 * absent, not decryptable, or not a JSON object — the fingerprint is left
 * unset rather than written from a value the live paths would never produce.
 */
function decryptCredentials(
  value: string | null | undefined,
): Record<string, string> | null {
  if (!value) return null;
  let plaintext: string;
  try {
    plaintext = AuthService.fixedDecryption(value);
  } catch {
    try {
      plaintext = decryptLegacyCbc(value);
    } catch {
      return null;
    }
  }
  try {
    const parsed: unknown = JSON.parse(plaintext);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, string>;
  } catch {
    return null;
  }
}

/**
 * Mirror `StorageService.#computeFingerprint`: Backblaze B2 keys on `keyId`,
 * every other S3-compatible provider on `accessKeyId`. Uses the shared
 * `accountFingerprint` util so a backfilled value matches the one the live
 * save paths compute (and therefore the unique/dedupe checks).
 */
function storageAccountFingerprint(
  type: string,
  credentials: string | null | undefined,
): string | undefined {
  const parsed = decryptCredentials(credentials);
  if (!parsed) return undefined;
  const key =
    type === 'BACKBLAZE_B2' ? parsed.keyId : parsed.accessKeyId;
  return key ? accountFingerprint(type, key) : undefined;
}

/**
 * Mirror `OrgShortLinkSettingsService.computeAccountFingerprint`: identifier,
 * custom domain, then the canonical sorted credentials.
 */
function shortLinkAccountFingerprint(
  identifier: string,
  credentials: string | null | undefined,
  customDomain: string | null | undefined,
): string | undefined {
  const parsed = decryptCredentials(credentials);
  if (!parsed || Object.keys(parsed).length === 0) return undefined;
  const canonical = Object.keys(parsed)
    .sort()
    .map((k) => `${k}=${parsed[k]}`)
    .join('&');
  return accountFingerprint(identifier, customDomain ?? '', canonical);
}

@Injectable()
export class BackfillService {
  private readonly _logger = new Logger(BackfillService.name);

  constructor(
    private prisma: PrismaService,
    private _ledger: MigrationLedgerRepository,
    private _defaultsSeed?: DefaultsSeedService,
    // Optional so the existing unit specs and non-storage deployments can still
    // construct the service; production DI always supplies it.
    @Optional() private _storage?: StorageService,
  ) {}

  async backfill() {
    // KAN-2824: record the Pinterest click-rate cutoff before any slower boot
    // step runs. The backend already serves traffic while those steps work; if
    // the cutoff were recorded only when the click-rate step is reached, rows
    // written by v2 in that window would carry a createdAt before the cutoff
    // and be multiplied by 100 again. Persist it once here and reuse it below;
    // if recording fails, skip the conversion rather than taking a later cutoff
    // and retry on the next boot.
    let pinClickRateCutoff: Date | null = null;
    if (!(await this._wasApplied(PIN_CLICK_RATE_LEDGER_KEY))) {
      try {
        pinClickRateCutoff = await this.persistPinClickRateCutoff();
      } catch (e) {
        this._logSkipped('Pinterest pin click rate percent', e);
      }
    }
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
    // KAN-2740: pre-v2 replicas keep writing providerId = '' for LOCAL
    // accounts during a rolling deploy. The partial provider-identity index
    // ignores blanks, and this repeatable reconciliation normalises them to
    // NULL on every boot so old rows heal without a manual SQL step.
    await this._runStep('blank provider identities', (tx) =>
      this.reconcileBlankProviderIds(tx),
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
    // One-time repair for fingerprints written by the old backfill, whose
    // SHA-1 hash of the encrypted blob never matched the live SHA-256 value.
    await this._runStep(
      'account fingerprint repair',
      (tx) => this.repairAccountFingerprints(tx),
      true,
    );
    // Reconciliation scan: TIFFs uploaded before the upload MIME map learned
    // `.tif` were stored as documents. New legacy rows can keep appearing until
    // that fix is deployed, so re-scan every boot; after the first pass this is
    // a no-op. Deliberately outside `_runStep`: each row's write commits on its
    // own, so a backlog that outlives Prisma's 5 s interactive-transaction
    // timeout keeps progressing instead of rolling back and repeating forever.
    try {
      await this.backfillTiffMediaTypes();
    } catch (e) {
      this._logger.warn(
        `Backfill step "TIFF media rows" skipped: ${
          (e as Error).message.split('\n')[0]
        }`,
      );
    }

    // KAN-1574: inline Designer assets saved before #1839 are `type: 'image'`
    // rows whose bytes are still TIFF, so browsers cannot draw them. Convert
    // them in place and repoint the design documents that reference them.
    // Like the document-row backfill above, each row commits on its own and a
    // converted row no longer matches the scan, so a re-run is a no-op.
    try {
      await this.backfillInlineTiffAssets();
    } catch (e) {
      this._logger.warn(
        `Backfill step "inline TIFF design assets" skipped: ${
          (e as Error).message.split('\n')[0]
        }`,
      );
    }

    // One-time data migrations (oneTime = true): ledger-gated so they run once.
    await this._runStep(
      'local storage mount repair',
      (tx) => this.detachLocalStorageMounts(tx),
      true,
    );
    // RAG media providers self-disables by stripping its blob, but ledger-gate it too so a
    // re-add of the blob doesn't silently re-run the migration.
    await this._runStep(
      'RAG media providers',
      (tx) => this.migrateRagSettingsMediaProviders(tx),
      true,
    );
    // Per-org seeding runs 21 category resolutions/upserts per org — far more
    // than Prisma's 5 s interactive-transaction budget on a multi-org instance,
    // even though it uses the base client. Run it outside the transaction so a
    // large deployment can finish and be ledger-marked applied.
    await this._runOneTimeStepOutsideTransaction(
      'AI/media default models',
      () => this.backfillDefaultModels(),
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
    // A legacy install can have many matching previews; each update commits on
    // its own outside the boot transaction so a scan cannot hit P2028.
    await this._runOneTimeStepOutsideTransaction(
      'agent design preview visibility',
      () => this.backfillAgentDesignPreviews(),
    );
    // KAN-1171/KAN-2823: one-time full repair for rows whose provenance was
    // already populated (by the folder-derived migration or an old backend) but
    // disagrees with the stored path. The original KAN-1171 ledger marker may
    // already be applied on existing deployments, so this uses its own key.
    // Runs outside a single interactive transaction and compares-and-sets each
    // row; only organizations with a non-LOCAL storage config can own one.
    await this._runOneTimeStepOutsideTransaction(
      'file storage provenance repair',
      () => this.repairFileStorageProvenance(),
    );
    // KAN-1171/KAN-2743: reconcile NULL provenance rows from the stored path.
    // Old backends during a rolling deploy (and v1.x replicas after the old
    // one-time ledger marker) write `storageProviderId = NULL` even when the
    // bytes live in an org's BYO bucket, so this must run every boot instead of
    // being ledger-gated. Limited to organizations that own a non-LOCAL storage
    // config so platform-only deployments never scan File on boot. Runs outside
    // a single interactive transaction: it pages the NULL rows in idempotent
    // batches, which would exceed Prisma's 5s transaction timeout on a real
    // deployment. Partial progress is safe to keep.
    await this._runReconciliationStepOutsideTransaction(
      'file storage provenance',
      () => this.backfillFileStorageProvenance(),
    );
    // Reconciliation step (oneTime = false): legacy rows get an empty array
    // from the additive column migration, and rows written by older replicas
    // during a rolling deploy can also leave it empty. Re-scan every boot so
    // those rows are healed; the cleanup reference guard fails closed until
    // then. Runs outside the boot transaction: each row write is its own short
    // updateMany so a large table cannot hit Prisma's 5 s interactive timeout.
    await this._runReconciliationStepOutsideTransaction(
      'file storage identity keys',
      () => this.backfillFileStorageIdentityKeys(),
    );
    // Recipient-scoped in-app delivery is staged in NotificationDelivery so
    // base replicas do not treat unread delivery rows as read. Rows written by
    // base replicas during a rolling deploy (recipientScoped false / no
    // delivery rows) stay readable through legacy compatibility; this
    // reconciliation materializes their delivery rows and preserves legacy read
    // state. Repeatable every boot so transition rows cannot stay permanent.
    await this._runReconciliationStepOutsideTransaction(
      'notification deliveries',
      () => this.backfillNotificationDeliveries(),
    );
    await this._runStep(
      'org AI budget caps',
      (tx) => this.migrateOrgBudgetCaps(tx),
      true,
    );
    // Builds before the cleanupErrorCode fix overwrote a failed submission's
    // original error code with cleanup_pending. Repair rows still waiting for a
    // cleanup and rows that already settled with no error code, so the failed
    // handler_unavailable submission keeps its Resume action.
    await this._runStep(
      'template store cleanup errors',
      (tx) => this.backfillTemplateStoreCleanupErrors(tx),
      true,
    );
    // KAN-1601: Pinterest PIN_CLICK_RATE used to be stored as a 0–1 fraction
    // while percent consumers render 0–100. A multiplication is not idempotent,
    // so this step also writes its own ledger marker in the same transaction
    // (see `_runStep`'s `ledgerInTransaction`) and selects rows by write time,
    // not value — weekly flow sums can exceed 1 and a corrected 0.45% read is
    // indistinguishable from a legacy 45% fraction. The cutoff was persisted
    // at boot start above (KAN-2824), before the slow steps that precede this.
    await this._runPinClickRatePercentBackfill(pinClickRateCutoff);
    // KAN-1136 upgrades: rebuild the daily channel flow points written by the
    // old lifetime/range-total adapters. Do not delete stored rows — enqueue the
    // existing 90-day per-integration backfill (idempotent upserts) once. X and
    // TikTok emit explicit zeroes for empty window days, so the re-run
    // overwrites the inflated rows; rows older than 90 days keep their values.
    if (isInngestEnabled()) {
      await this._runOneTimeSideEffect(
        'channel analytics attribution backfill',
        () => this.enqueueChannelAnalyticsAttributionBackfill(),
      );
    }
    // Each post is written with its own short compare-and-set statement
    // outside an interactive transaction, so a large backlog does not hold row
    // locks on every matched post for the whole pass.
    await this._runOneTimeStepOutsideTransaction(
      'Mastodon favourites into post lastLikes',
      () => this.backfillMastodonFavouriteLikes(),
    );
    // Heals rules left behind by channels deleted before the delete route
    // removed them. The sweep already ignores them, but the rule list must not
    // keep showing a rule for a channel that no longer exists.
    await this._runStep(
      'alert rules for deleted channels',
      (tx) => this.deleteAlertRulesForDeletedChannels(tx),
      true,
    );
    // KAN-2791: digest rows queued before enqueue-side eligibility checks could
    // belong to placeholder login recipients (wallet/Farcaster ids without `@`
    // or synthetic `*.login.postmill.local` addresses) that can never be
    // mailed. Those rows could never be delivered or cleaned by the digest
    // sender, so remove them once at upgrade.
    await this._runOneTimeStepOutsideTransaction(
      'digest rows for placeholder recipients',
      () => this.deleteDigestRowsForPlaceholderRecipients(),
    );
    // v1.0.0 cut-over guard: must be the LAST one-time step so every other
    // migration has run before values are rewritten to their final format.
    await this._runOneTimeStepOutsideTransaction(
      'legacy secret re-encryption',
      () => this.reencryptLegacySecrets(),
    );

    // Must run AFTER "legacy secret re-encryption": pre-v1.0 the Skool connect
    // path stored the cookie with the AES-CBC writer, which this step cannot
    // recognize as a signed JWT. Running first would flag (and look like) an
    // unrecoverable row before the legacy step had a chance to re-encrypt it.
    // A reconciliation step (oneTime = false) so a rolling deploy where an
    // older binary still writes the signed-JWT shape self-heals on the next
    // boot. Rewrites are idempotent.
    await this._runStep('skool legacy cookie rows', (tx) =>
      this.repairLegacySkoolCookieRows(tx),
    );
  }

  // Pre-v1.7 Skool extension refreshes signed the cookie JSON instead of
  // encrypting it (see recoverLegacySkoolCookieJson). Recover those rows in
  // place so a channel whose extension is gone keeps working and organization
  // export no longer has to ship an unreadable JWT. A row that cannot prove it
  // was minted here (rotated JWT_SECRET, tampered value, or a different
  // provider) is left alone; for Skool it is flagged for reconnect and the
  // stored value is kept (the UI already asks for a reconnect on that flag, so
  // clearing it would only lose evidence for a manual recovery).
  private async repairLegacySkoolCookieRows(tx: Prisma.TransactionClient) {
    const rows = await tx.integration.findMany({
      where: {
        AND: [
          { customInstanceDetails: { not: null } },
          { NOT: { customInstanceDetails: { startsWith: 'v2:' } } },
        ],
      },
      select: {
        id: true,
        providerIdentifier: true,
        customInstanceDetails: true,
      },
    });

    let repaired = 0;
    let flagged = 0;
    for (const row of rows) {
      const stored = row.customInstanceDetails;
      if (typeof stored !== 'string' || !stored) continue;

      const recovered = recoverLegacySkoolCookieJson(stored);
      if (recovered) {
        await tx.integration.updateMany({
          // Compare-and-set: an extension refresh may have written a fresh
          // `v2:` cookie between the scan and this write (rolling deploys are
          // exactly when both binaries run). Never overwrite that newer value.
          where: { id: row.id, customInstanceDetails: stored },
          data: { customInstanceDetails: AuthService.fixedEncryption(recovered) },
        });
        repaired++;
        continue;
      }

      if (row.providerIdentifier === 'skool') {
        await tx.integration.updateMany({
          where: { id: row.id, customInstanceDetails: stored },
          data: { refreshNeeded: true },
        });
        flagged++;
      }
    }

    if (repaired || flagged) {
      this._logger.log(
        `skool legacy cookie rows: ${repaired} re-encrypted, ` +
          `${flagged} flagged for reconnect (${rows.length} non-v2: rows scanned)`,
      );
    }
  }

  // One-time side effect (event emission) that must not run inside the
  // backfill transaction. The ledger marker is written only after the action
  // completes, so an enqueue failure is retried on the next boot.
  private async _runOneTimeSideEffect(
    label: string,
    fn: () => Promise<void>
  ): Promise<void> {
    const key = `backfill:${label}`;
    try {
      if (await this._ledger.wasApplied(key)) return;
    } catch {
      // MigrationLedger table may not exist yet — treat as "not applied, proceed".
    }
    try {
      await fn();
      try {
        await this._ledger.markApplied(key);
      } catch {
        // Ledger write failure must not fail the boot; the step simply re-runs next time.
      }
    } catch (e) {
      this._logger.warn(
        `Backfill step "${label}" skipped: ${
          (e as Error).message.split('\n')[0]
        }`
      );
    }
  }

  // KAN-2791: remove queued/staged digest rows for placeholder login addresses
  // that can never receive mail. Pages the User table so a large deployment
  // does not load every account at once, and deletes each batch with its own
  // statement so partial progress commits.
  private async deleteDigestRowsForPlaceholderRecipients(): Promise<void> {
    let cursor: string | undefined;
    let removedQueue = 0;
    let removedDelivery = 0;
    for (;;) {
      const users = await this.prisma.user.findMany({
        where: cursor ? { id: { gt: cursor } } : undefined,
        orderBy: { id: 'asc' },
        select: { id: true, email: true },
        take: BACKFILL_BATCH_SIZE,
      });
      if (users.length === 0) break;
      cursor = users[users.length - 1].id;
      const ids = users
        .filter((user) => isPlaceholderLoginEmail(user.email))
        .map((user) => user.id);
      if (ids.length > 0) {
        const [queue, delivery] = await Promise.all([
          this.prisma.notificationDigestQueue.deleteMany({
            where: { userId: { in: ids } },
          }),
          this.prisma.notificationDigestDelivery.deleteMany({
            where: { userId: { in: ids } },
          }),
        ]);
        removedQueue += queue.count;
        removedDelivery += delivery.count;
      }
    }
    if (removedQueue || removedDelivery) {
      this._logger.log(
        `digest rows for placeholder recipients: removed ${removedQueue} queued and ${removedDelivery} staged row(s)`,
      );
    }
  }

  // KAN-1905: the normal channel-delete route used to soft-delete the channel
  // without deleting its scoped alert rules. Ledger-gated one-time cleanup of
  // the rows that survived before the route fix. Org-wide rules
  // (integrationId null) and live channels' rules are untouched.
  private async deleteAlertRulesForDeletedChannels(tx: Prisma.TransactionClient) {
    const removed = await tx.analyticsAlertRule.deleteMany({
      where: {
        integration: { is: { deletedAt: { not: null } } },
      },
    });
    if (removed.count) {
      this._logger.log(
        `alert rules for deleted channels: removed ${removed.count} rule(s)`,
      );
    }
  }

  private async enqueueChannelAnalyticsAttributionBackfill(): Promise<void> {
    const integrations = await this.prisma.integration.findMany({
      where: {
        type: 'social',
        providerIdentifier: {
          in: CHANNEL_ATTRIBUTION_BACKFILL_PROVIDERS,
        },
        deletedAt: null,
      },
      select: { id: true, organizationId: true },
    });

    for (const integration of integrations) {
      await inngest.send({
        // Stable id: a boot retried after a partial enqueue is deduplicated.
        id: `analytics-attribution-backfill:${integration.id}`,
        name: 'analytics/backfill',
        data: {
          integrationId: integration.id,
          organizationId: integration.organizationId,
        },
      });
    }

    this._logger.log(
      `Channel analytics attribution backfill enqueued for ${integrations.length} integration(s)`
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
    // on NON-nullable String fields (Integration.token), and the
    // typeof guard below already skips null values for the nullable columns.
    let cursor: string | undefined;
    let rewritten = 0;
    let undecryptable = 0;
    let skipped = 0;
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
        // Compare-and-set on the value we read: a concurrent writer (e.g. a token
        // refresh during a rolling upgrade) may have already replaced the legacy
        // value with a `v2:` one. In that case the predicate matches nothing and
        // the newer value is kept instead of being overwritten with stale data.
        const { count } = await delegate.updateMany({
          where: { id: row.id, [column]: value },
          data: { [column]: AuthService.fixedEncryption(plaintext) },
        });
        if (count > 0) rewritten++;
        else skipped++;
      }

      cursor = rows[rows.length - 1].id;
    }

    this._logger.log(
      `legacy secret re-encryption: ${model}.${column} — ${rewritten} rewritten, ` +
        `${skipped} changed since read, ${undecryptable} undecryptable ` +
        `(${scanned} non-v2: rows scanned)`,
    );
  }

  private async _runStep(
    label: string,
    fn: (tx: Prisma.TransactionClient) => Promise<void>,
    oneTime = false,
    ledgerInTransaction = false,
    timeout?: number,
    options: { transaction?: boolean } = {},
  ): Promise<void> {
    const key = `backfill:${label}`;
    if (oneTime && (await this._wasApplied(key))) return;
    try {
      if (options.transaction === false) {
        // Long-running batch scans opt out: Prisma's interactive transactions
        // time out after 5s, so a full-table backfill must page outside one.
        await fn(this.prisma as unknown as Prisma.TransactionClient);
      } else {
        await this.prisma.$transaction(async (tx) => {
          if (oneTime && ledgerInTransaction) {
            // Challenge the unique key BEFORE the mutation. Concurrent replicas
            // both pass the wasApplied() read above; the loser blocks on this
            // insert and then aborts on the unique violation, so it cannot scale
            // the same rows again. A rolled-back step removes the marker too.
            await tx.migrationLedger.create({ data: { key } });
          }
          await fn(tx);
        }, timeout ? { timeout } : undefined);
      }
      // Only mark applied AFTER the transaction succeeds — a step that throws on a
      // not-yet-present column must retry on the next boot.
      if (oneTime && !ledgerInTransaction) await this._markApplied(key);
    } catch (e) {
      this._logSkipped(label, e);
    }
  }

  /**
   * One-time steps that can run past Prisma's 5 s interactive-transaction
   * timeout (per-row FS/network or crypto work, per-org seeding) must not run
   * inside one: it would abort the step with P2028 and it would rerun from
   * scratch on every boot.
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

  /**
   * Reconciliation steps that run on every boot and write per-row short
   * statements outside an interactive transaction, so partial progress commits
   * and a crash/timeout resumes from the rows that still need healing.
   */
  private async _runReconciliationStepOutsideTransaction(
    label: string,
    fn: () => Promise<unknown>,
  ): Promise<void> {
    try {
      await fn();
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
    const ownerRoleIds = appRoles
      .filter((r: { key: string }) => r.key === 'owner')
      .map((r: { id: string }) => r.id);
    const ownerIdSet = new Set(ownerRoleIds);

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

      // Never mint a second enabled owner: only promote the earliest roleless
      // membership when the organization has no enabled owner yet. Disabled
      // owners do not count, and existing owners may hold any system owner
      // role id (pre-reconciliation duplicates).
      const hasEnabledOwner = memberships.some(
        (m: { roleId: string | null; disabled?: boolean }) =>
          !m.disabled && !!m.roleId && ownerIdSet.has(m.roleId),
      );
      const earliestRolelessId = memberships.find(
        (m: { roleId: string | null }) => !m.roleId,
      )?.id;

      for (const m of memberships) {
        if (m.roleId) continue;

        const roleId =
          !hasEnabledOwner && m.id === earliestRolelessId
            ? ownerRoleId
            : memberRoleId;
        // Compare-and-set: only fill the role while the membership is still
        // unassigned, so a concurrent invite/role change is never overwritten.
        await tx.userOrganization.updateMany({
          where: { id: m.id, roleId: null },
          data: { roleId },
        });
      }
    }
  }

  private async reconcileBlankProviderIds(tx: Prisma.TransactionClient) {
    const { count } = await tx.user.updateMany({
      where: { providerId: '' },
      data: { providerId: null },
    });
    if (count) {
      this._logger.log(`blank provider identities: normalized ${count} user(s)`);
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
      // Same values and util as the live save path: a backfilled fingerprint
      // has to match the one StorageService computes or dedupe misses the row.
      const fp = storageAccountFingerprint(config.type, config.credentials);
      if (!fp) continue;
      if (await this._storageFingerprintTaken(tx, config, fp)) continue;

      // Compare-and-set: only derive the fingerprint from the values we read
      // while the column is still null; a concurrent config save may have
      // written a fresh fingerprint already.
      await tx.storageProviderConfig.updateMany({
        where: { id: config.id, accountFingerprint: null },
        data: { accountFingerprint: fp },
      });
    }
  }

  /**
   * KAN-1442: mount() used to accept the LOCAL config, creating FileFolder rows
   * bound to it. LOCAL is the platform base, so those folders are hosted
   * storage; detach the binding and clear the bogus mounted flag. mount() now
   * refuses LOCAL, so this only repairs rows written before that guard.
   */
  private async detachLocalStorageMounts(tx: Prisma.TransactionClient) {
    await tx.fileFolder.updateMany({
      where: { storageProvider: { is: { type: StorageProviderType.LOCAL } } },
      data: { storageProviderId: null },
    });

    await tx.storageProviderConfig.updateMany({
      where: { type: StorageProviderType.LOCAL, mounted: true },
      data: { mounted: false },
    });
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
        const fp = shortLinkAccountFingerprint(
          config.identifier,
          config.credentials,
          config.customDomain,
        );
        if (fp && !(await this._shortLinkFingerprintTaken(tx, config, fp))) {
          updates.accountFingerprint = fp;
        }
      }

      if (Object.keys(updates).length > 0) {
        // Compare-and-set per field we are filling: only write a field while it
        // is still null, so a concurrent config save is never overwritten.
        await tx.orgShortLinkConfig.updateMany({
          where: {
            id: config.id,
            ...(updates.name !== undefined ? { name: null } : {}),
            ...(updates.accountFingerprint !== undefined
              ? { accountFingerprint: null }
              : {}),
          },
          data: updates,
        });
      }
    }
  }

  /**
   * One-time repair for rows the old backfill stamped with its SHA-1/16-char
   * hash of the *encrypted* credentials. That value never matches the live
   * SHA-256 account fingerprint, and the `accountFingerprint: null` predicate
   * never revisits it. Recompute from the decrypted credentials and correct
   * mismatches; a row whose recomputed value would collide with another row's
   * fingerprint is left alone (the duplicate is real data, not this step's job).
   */
  private async repairAccountFingerprints(tx: Prisma.TransactionClient) {
    let repaired = 0;
    let collisions = 0;

    const storageConfigs = await tx.storageProviderConfig.findMany({
      where: { accountFingerprint: { not: null } },
      select: {
        id: true,
        organizationId: true,
        type: true,
        credentials: true,
        accountFingerprint: true,
      },
    });
    for (const config of storageConfigs) {
      const expected = storageAccountFingerprint(config.type, config.credentials);
      if (!expected || expected === config.accountFingerprint) continue;
      if (await this._storageFingerprintTaken(tx, config, expected)) {
        collisions++;
        continue;
      }
      await tx.storageProviderConfig.updateMany({
        where: { id: config.id, accountFingerprint: config.accountFingerprint },
        data: { accountFingerprint: expected },
      });
      repaired++;
    }

    const shortLinks = await tx.orgShortLinkConfig.findMany({
      where: { accountFingerprint: { not: null } },
      select: {
        id: true,
        organizationId: true,
        identifier: true,
        version: true,
        customDomain: true,
        credentials: true,
        accountFingerprint: true,
      },
    });
    for (const config of shortLinks) {
      const expected = shortLinkAccountFingerprint(
        config.identifier,
        config.credentials,
        config.customDomain,
      );
      if (!expected || expected === config.accountFingerprint) continue;
      if (await this._shortLinkFingerprintTaken(tx, config, expected)) {
        collisions++;
        continue;
      }
      await tx.orgShortLinkConfig.updateMany({
        where: { id: config.id, accountFingerprint: config.accountFingerprint },
        data: { accountFingerprint: expected },
      });
      repaired++;
    }

    this._logger.log(
      `account fingerprints: ${repaired} repaired, ${collisions} left as duplicates`,
    );
  }

  private async _storageFingerprintTaken(
    tx: Prisma.TransactionClient,
    config: { id: string; organizationId: string },
    fingerprint: string,
  ): Promise<boolean> {
    const clash = await tx.storageProviderConfig.findFirst({
      where: {
        organizationId: config.organizationId,
        accountFingerprint: fingerprint,
        NOT: { id: config.id },
      },
      select: { id: true },
    });
    return !!clash;
  }

  private async _shortLinkFingerprintTaken(
    tx: Prisma.TransactionClient,
    config: { id: string; organizationId: string; identifier: string; version: string },
    fingerprint: string,
  ): Promise<boolean> {
    const clash = await tx.orgShortLinkConfig.findFirst({
      where: {
        organizationId: config.organizationId,
        identifier: config.identifier,
        version: config.version,
        accountFingerprint: fingerprint,
        NOT: { id: config.id },
      },
      select: { id: true },
    });
    return !!clash;
  }

  private async backfillDefaultModels() {
    if (!this._defaultsSeed) {
      this._logger.warn('DefaultsSeedService not available; skipping default-model backfill');
      return;
    }
    const orgs = await this.prisma.organization.findMany({
      select: { id: true },
    });
    const failedOrgIds: string[] = [];
    for (const org of orgs) {
      try {
        await this._defaultsSeed.seedUnset(org.id);
      } catch (err) {
        failedOrgIds.push(org.id);
        this._logger.warn(
          `Default-model backfill failed for org ${org.id}: ${(err as Error).message}`,
        );
      }
    }
    // Throw after the whole sweep so _runStep does not mark this one-time step
    // applied. The ledger gate then retries it on a later boot, and seedUnset
    // only writes categories that are still unset, so the orgs that already
    // succeeded are no-ops on the retry.
    if (failedOrgIds.length > 0) {
      const sample = failedOrgIds.slice(0, 10).join(', ');
      const suffix =
        failedOrgIds.length > 10 ? `, … (${failedOrgIds.length} total)` : '';
      throw new Error(
        `Default-model backfill failed for ${failedOrgIds.length}/${orgs.length} organization(s): ${sample}${suffix}`,
      );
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
   * Persist the cutoff from the first attempt outside the conversion
   * transaction. Called at the start of `backfill()` (KAN-2824) so the cutoff
   * predates any v2 write made while the slower boot steps run. If the
   * conversion transaction times out or rolls back, the marker is gone but this
   * cutoff remains, so a later successful boot still ignores rows the v2
   * adapter wrote after the upgrade. The unique key + skip duplicates makes
   * concurrent first boots converge on one recorded cutoff.
   */
  private async persistPinClickRateCutoff(): Promise<Date> {
    const db = this.prisma;
    await db.migrationLedger.createMany({
      data: [{ key: PIN_CLICK_RATE_CUTOFF_KEY }],
      skipDuplicates: true,
    });
    const row = await db.migrationLedger.findUnique({
      where: { key: PIN_CLICK_RATE_CUTOFF_KEY },
      select: { appliedAt: true },
    });
    if (!row) {
      throw new Error(
        `Missing backfill cutoff row ${PIN_CLICK_RATE_CUTOFF_KEY}`,
      );
    }
    return row.appliedAt;
  }

  private async _runPinClickRatePercentBackfill(cutoff: Date | null) {
    if (!cutoff) return;
    try {
      await this._runStep(
        'Pinterest pin click rate percent',
        (tx) => this.backfillPinClickRatePercent(tx, cutoff),
        true,
        true,
        PIN_CLICK_RATE_BACKFILL_TIMEOUT_MS,
      );
    } catch (e) {
      this._logSkipped('Pinterest pin click rate percent', e);
    }
  }

  /**
   * KAN-1601: Pinterest's PIN_CLICK_RATE arrives as a 0–1 fraction, but percent
   * metrics are stored and rendered as 0–100. The adapter now normalizes on
   * write; convert rows written before the recorded cutoff once so historical
   * KPIs, charts, drills and alert rules match.
   *
   * Rows are selected by write time, never by value: a weekly flow sum may be
   * above 1 (e.g. 1.05), and a corrected low rate (0.45%) is otherwise
   * indistinguishable from a legacy fraction (45%). `AnalyticsSnapshot` refreshes
   * `createdAt` on every channel write, so rows the new adapter writes after the
   * cutoff are left alone.
   *
   * `gte`/`lte` alert-rule thresholds are compared directly with snapshot values
   * and also become an anomaly `baseline` when they fire, so they convert too.
   * `change_pct` thresholds are week-over-week percentages and stay as they are.
   */
  private async backfillPinClickRatePercent(
    tx: Prisma.TransactionClient,
    cutoff: Date,
  ) {
    const snapshots = await tx.$executeRaw(Prisma.sql`
      UPDATE "AnalyticsSnapshot"
      SET "value" = "value" * 100
      WHERE "metric" = 'pin_click_rate' AND "createdAt" < ${cutoff}
    `);

    // The Pinterest adapter does not emit post-level click rate today, but the
    // metric key is shared; normalize any historical rows the same way.
    const postSnapshots = await tx.$executeRaw(Prisma.sql`
      UPDATE "PostAnalyticsSnapshot"
      SET "value" = "value" * 100
      WHERE "metric" = 'pin_click_rate' AND "createdAt" < ${cutoff}
    `);

    const anomalies = await tx.$executeRaw(Prisma.sql`
      UPDATE "AnalyticsAnomaly"
      SET "value" = "value" * 100, "baseline" = "baseline" * 100
      WHERE "metric" = 'pin_click_rate' AND "createdAt" < ${cutoff}
    `);

    const rules = await tx.$executeRaw(Prisma.sql`
      UPDATE "AnalyticsAlertRule"
      SET "threshold" = "threshold" * 100
      WHERE "metric" = 'pin_click_rate'
        AND "comparator" IN ('gte', 'lte')
        AND "updatedAt" < ${cutoff}
    `);

    if (snapshots || postSnapshots || anomalies || rules) {
      this._logger.log(
        `Pinterest pin click rate percent: ${snapshots} snapshot(s), ` +
          `${postSnapshots} post snapshot(s), ${anomalies} anomaly(ies), ` +
          `${rules} alert rule(s) converted`,
      );
    }
  }

  /**
   * KAN-998: before the upload MIME map learned `.tif`, `mimeFromName()` fell
   * back to `application/octet-stream`, so TIFF uploads were persisted with
   * `type: 'document'`. That leaves old rows invisible to the image pickers.
   * Under the agreed approach (a) we cannot just relabel them: a raw TIFF in
   * the Designer/pickers reintroduces the bug #1434 fixes. Convert each legacy
   * single-page TIFF object to PNG with {@link convertTiffToPng}, store the PNG
   * through the row's own adapter, and update the row.
   *
   * KAN-2744: never destroy the original bytes. The old TIFF object is kept so
   * multi-page scans, CMYK and layered masters stay recoverable even when only
   * page 1 is shown, and multi-page inputs are left as documents untouched.
   * Reads are capped at the image upload limit before buffering (and streamed
   * through the adapter), so one huge TIFF cannot exhaust backend memory on
   * every boot.
   *
   * Idempotent: converted rows are `image` rows with `.png` paths and no longer
   * match the scan. Reads in id-ordered pages, processes rows with bounded
   * concurrency, and writes each row in its own short round trip (outside the
   * boot transaction), so a crash or a large backlog resumes on the next boot.
   * Each update is compare-and-set on the path, names and metadata it read, so
   * a concurrent edit or replacement leaves the row untouched for a later pass.
   */
  private async backfillTiffMediaTypes(
    db: Pick<PrismaService, 'file'> = this.prisma,
  ) {
    if (!this._storage) {
      this._logger.warn(
        'TIFF media conversion skipped: StorageService is unavailable',
      );
      return;
    }
    const storage = this._storage;
    let cursor: string | undefined;
    let converted = 0;
    let failed = 0;

    for (;;) {
      const rows = await db.file.findMany({
        where: {
          deletedAt: null,
          type: 'document',
          path: { contains: '.tif', mode: 'insensitive' },
          OR: [
            {
              metadata: {
                path: [TIFF_BACKFILL_SKIPPED_KEY],
                equals: Prisma.AnyNull,
              },
            },
            {
              metadata: {
                path: [TIFF_BACKFILL_SKIPPED_KEY],
                equals: false,
              },
            },
          ],
          // Keyset paging on the id, not a Prisma cursor: a converted row no
          // longer matches `type: 'document'`, so a cursor + skip would drop
          // the first unprocessed row of the page.
          ...(cursor ? { id: { gt: cursor } } : {}),
        },
        select: {
          id: true,
          path: true,
          thumbnail: true,
          name: true,
          originalName: true,
          metadata: true,
          organizationId: true,
          folderId: true,
          storageProviderId: true,
          fileSize: true,
        },
        orderBy: { id: 'asc' },
        take: TIFF_MEDIA_BATCH_SIZE,
      });

      if (!rows.length) break;

      let next = 0;
      const workers = Array.from(
        { length: Math.min(TIFF_CONVERSION_CONCURRENCY, rows.length) },
        async () => {
          while (next < rows.length) {
            const row = rows[next++];
            if (!isTiffPath(row.path)) continue;
            const outcome = await this.convertTiffRow(db, storage, row);
            if (outcome === 'converted') converted += 1;
            else failed += 1;
          }
        },
      );
      await Promise.all(workers);

      cursor = rows[rows.length - 1].id;
      if (rows.length < TIFF_MEDIA_BATCH_SIZE) break;
    }

    if (converted || failed) {
      this._logger.log(
        `TIFF media rows: ${converted} converted to PNG, ${failed} left as documents`,
      );
    }
  }

  private async convertTiffRow(
    db: Pick<PrismaService, 'file'>,
    storage: StorageService,
    row: TiffBackfillRow,
  ): Promise<'converted' | 'failed'> {
    const declaredSize = tiffDeclaredSize(row);
    if (declaredSize > TIFF_BACKFILL_MAX_BYTES) {
      this._logger.warn(
        `TIFF media row ${row.id} left as a document: file size ` +
          `${declaredSize} exceeds the ${TIFF_BACKFILL_MAX_BYTES}-byte ` +
          `conversion cap`,
      );
      await this._markTiffRowSkipped(db, row, 'document');
      return 'failed';
    }

    let adapter: IStorageAdapter;
    try {
      adapter = (
        await storage.resolveAdapterForFile(row, row.organizationId)
      ).adapter;
    } catch (e) {
      this._logger.warn(
        `TIFF media row ${row.id} left as a document: could not resolve its ` +
          `storage adapter (${(e as Error).message.split('\n')[0]})`,
      );
      return 'failed';
    }

    let tiff: Buffer;
    try {
      tiff = await readStoredTiffCapped(
        adapter,
        row.path,
        TIFF_BACKFILL_MAX_BYTES,
      );
    } catch (e) {
      this._logger.warn(
        `TIFF media row ${row.id} left as a document: ${
          (e as Error).message.split('\n')[0]
        }`,
      );
      if (e instanceof CappedStreamError) {
        await this._markTiffRowSkipped(db, row, 'document');
      }
      return 'failed';
    }

    let png: ConvertedPng;
    try {
      const pages = await getTiffPageCount(tiff);
      if (pages > 1) {
        this._logger.warn(
          `TIFF media row ${row.id} left as a document: multi-page TIFF ` +
            `(${pages} pages) is not converted`,
        );
        await this._markTiffRowSkipped(db, row, 'document');
        return 'failed';
      }
      png = await convertTiffToPng(tiff);
    } catch (e) {
      this._logger.warn(
        `TIFF media row ${row.id} left as a document: ${
          (e as Error).message.split('\n')[0]
        }`,
      );
      await this._markTiffRowSkipped(db, row, 'document');
      return 'failed';
    }

    let pngPath: string;
    try {
      pngPath = await adapter.writeBuffer(png.data, 'image/png');
    } catch (e) {
      this._logger.warn(
        `TIFF media row ${row.id} left as a document: could not store the PNG (${
          (e as Error).message.split('\n')[0]
        })`,
      );
      return 'failed';
    }

    const nextMetadata = {
      ...metadataRecord(row.metadata),
      mimeType: 'image/png',
      width: png.width,
      height: png.height,
      originalTiffPath: row.path,
    };
    let count = 0;
    try {
      const identityOptions = await this.storedFileIdentityOptions(
        row.organizationId,
        {
          path: pngPath,
          thumbnail: row.thumbnail ?? null,
          metadata: nextMetadata as Prisma.JsonValue,
          storageProviderId: row.storageProviderId,
        },
        storage,
      );
      const result = await db.file.updateMany({
        where: {
          id: row.id,
          type: 'document',
          path: row.path,
          name: row.name,
          originalName: row.originalName,
          // Compare-and-set what we read: a concurrent path, name or metadata
          // edit leaves the row untouched and the next boot retries it.
          metadata:
            row.metadata === null
              ? { equals: Prisma.DbNull }
              : { equals: row.metadata as Prisma.InputJsonValue },
        },
        data: {
          path: pngPath,
          storageIdentityKeys: storedFileStorageIdentityKeys(
            row.organizationId,
            pngPath,
            row.thumbnail ?? null,
            generatedPosterUrlFromMetadata(nextMetadata),
            identityOptions,
            originalTiffPathFromMetadata(nextMetadata),
          ),
          name: pngName(row.name),
          originalName: pngName(row.originalName),
          type: 'image',
          fileSize: png.data.length,
          metadata: nextMetadata as Prisma.InputJsonValue,
        },
      });
      count = result.count;
    } catch (e) {
      await this._removeTiffObject(adapter, pngPath, row.id, 'unreferenced PNG');
      this._logger.warn(
        `TIFF media row ${row.id} left as a document: ${
          (e as Error).message.split('\n')[0]
        }`,
      );
      return 'failed';
    }

    if (count === 0) {
      // Another writer changed the row between our read and write; the PNG we
      // just stored is orphaned and the TIFF must stay.
      await this._removeTiffObject(adapter, pngPath, row.id, 'orphaned PNG');
      return 'failed';
    }

    // The old TIFF object is deliberately kept (KAN-2744): PNG conversion
    // flattens layered/CMYK masters and keeps only page 1 of multi-page input,
    // so deleting the object would make the original bytes unrecoverable. Live
    // posts that still reference the old path keep working too.
    return 'converted';
  }

  /**
   * KAN-2822: permanently mark a deterministic TIFF skip (over the cap,
   * multi-page or undecodable) so later boots and other instances do not
   * re-download it. Compare-and-set against the scanned row leaves a
   * concurrently edited row retryable instead of clobbering it.
   */
  private async _markTiffRowSkipped(
    db: Pick<PrismaService, 'file'>,
    row: TiffBackfillRow,
    type: 'document' | 'image',
  ): Promise<void> {
    try {
      await db.file.updateMany({
        where: {
          id: row.id,
          type,
          path: row.path,
          name: row.name,
          originalName: row.originalName,
          metadata:
            row.metadata === null
              ? { equals: Prisma.DbNull }
              : { equals: row.metadata as Prisma.InputJsonValue },
        },
        data: {
          metadata: {
            ...metadataRecord(row.metadata),
            [TIFF_BACKFILL_SKIPPED_KEY]: true,
          } as Prisma.InputJsonValue,
        },
      });
    } catch (e) {
      this._logger.warn(
        `TIFF media row ${row.id}: could not record the skipped marker (${
          (e as Error).message.split('\n')[0]
        })`,
      );
    }
  }

  private async _removeTiffObject(
    adapter: IStorageAdapter,
    path: string,
    rowId: string,
    what: string,
  ) {
    try {
      await adapter.removeFile(path);
    } catch (e) {
      this._logger.warn(
        `TIFF media row ${rowId}: could not remove ${what} ${path} (${
          (e as Error).message.split('\n')[0]
        })`,
      );
    }
  }

  /**
   * Restore the error code of submissions caught by the pre-cleanupErrorCode bug.
   *
   * A retried cleanup used to write the stale `cleanup_pending` value back as the
   * submission's errorCode, and the code after that bug settled the row as
   * `failed` with no error code. That removed the Resume action for
   * `handler_unavailable` submissions. The original message is never overwritten
   * by cleanup, so its stable prefix identifies the rows whose code can be
   * determined:
   *
   * - still `cleanup_pending`: seed cleanupErrorCode so the fixed cleanup can
   *   remove artifacts and restore the original code on its next pass;
   * - already settled with a null errorCode: write handler_unavailable directly.
   *
   * Conditional `updateMany` + the null/id checks keep this idempotent even
   * when several instances boot together.
   */
  private async backfillTemplateStoreCleanupErrors(tx: Prisma.TransactionClient) {
    const rows = await tx.templateStoreSubmission.findMany({
      where: {
        status: 'failed',
        errorMessage: { startsWith: TEMPLATE_STORE_HANDLER_UNAVAILABLE_PREFIX },
        OR: [{ errorCode: 'cleanup_pending' }, { errorCode: null }],
      },
      select: { id: true, errorCode: true, cleanupErrorCode: true },
    });

    let restored = 0;
    let awaitingCleanup = 0;
    for (const row of rows) {
      if (row.errorCode === 'cleanup_pending') {
        if (row.cleanupErrorCode !== null) continue;
        const updated = await tx.templateStoreSubmission.updateMany({
          where: { id: row.id, errorCode: 'cleanup_pending', cleanupErrorCode: null },
          data: { cleanupErrorCode: TEMPLATE_STORE_HANDLER_UNAVAILABLE_CODE },
        });
        awaitingCleanup += updated.count;
        continue;
      }
      const updated = await tx.templateStoreSubmission.updateMany({
        where: { id: row.id, errorCode: null },
        data: { errorCode: TEMPLATE_STORE_HANDLER_UNAVAILABLE_CODE },
      });
      restored += updated.count;
    }

    if (restored || awaitingCleanup) {
      this._logger.log(
        `template store cleanup errors: restored ${restored}, awaiting cleanup ${awaitingCleanup}`,
      );
    }
  }

  /**
   * KAN-1574: inline Designer assets saved before #1839 were materialized as
   * `type: 'image'` File rows containing raw TIFF bytes. The document row
   * points at the stored TIFF (`src` + `fileId`), which browsers cannot draw.
   * Convert each inline TIFF row to PNG with the same capped decoder used by
   * the store path, update the row in place (so `fileId` stays valid), and
   * repoint every design document that references the old path.
   *
   * Idempotent: the row becomes a `.png` image row and no longer matches the
   * scan, so a re-run is a no-op. Rows are read in id-ordered pages and writes
   * commit per row, outside the boot transaction, so a large backlog cannot hit
   * Prisma's interactive-transaction timeout. The old TIFF object is kept so a
   * Designer tab open across the deploy can still re-save its old path.
   */
  private async backfillInlineTiffAssets(db: PrismaService = this.prisma) {
    if (!this._storage) {
      this._logger.warn(
        'Inline TIFF design assets skipped: StorageService is unavailable',
      );
      return;
    }
    const storage = this._storage;
    let cursor: string | undefined;
    let converted = 0;
    let failed = 0;

    for (;;) {
      const rows = await db.file.findMany({
        where: {
          deletedAt: null,
          type: 'image',
          path: { contains: '.tif', mode: 'insensitive' },
          OR: [
            {
              metadata: {
                path: [TIFF_BACKFILL_SKIPPED_KEY],
                equals: Prisma.AnyNull,
              },
            },
            {
              metadata: {
                path: [TIFF_BACKFILL_SKIPPED_KEY],
                equals: false,
              },
            },
          ],
          ...(cursor ? { id: { gt: cursor } } : {}),
        },
        select: {
          id: true,
          path: true,
          thumbnail: true,
          name: true,
          originalName: true,
          metadata: true,
          organizationId: true,
          folderId: true,
          storageProviderId: true,
          fileSize: true,
        },
        orderBy: { id: 'asc' },
        take: TIFF_MEDIA_BATCH_SIZE,
      });

      if (!rows.length) break;

      let next = 0;
      const workers = Array.from(
        { length: Math.min(TIFF_CONVERSION_CONCURRENCY, rows.length) },
        async () => {
          while (next < rows.length) {
            const row = rows[next++];
            // The scan is intentionally path-based so it also finds rows whose
            // metadata was rewritten; only materialized Designer assets are in
            // scope here (regular TIFF images are handled by the upload path).
            if (!isDesignerInlineTiff(row)) continue;
            const outcome = await this.convertInlineTiffRow(db, storage, row);
            if (outcome === 'converted') converted += 1;
            else failed += 1;
          }
        },
      );
      await Promise.all(workers);

      cursor = rows[rows.length - 1].id;
      if (rows.length < TIFF_MEDIA_BATCH_SIZE) break;
    }

    if (converted || failed) {
      this._logger.log(
        `Inline TIFF design assets: ${converted} converted to PNG, ` +
          `${failed} left unchanged`,
      );
    }
  }

  private async convertInlineTiffRow(
    db: PrismaService,
    storage: StorageService,
    row: TiffBackfillRow,
  ): Promise<'converted' | 'failed'> {
    const declaredSize = tiffDeclaredSize(row);
    if (declaredSize > TIFF_BACKFILL_MAX_BYTES) {
      this._logger.warn(
        `Inline TIFF design asset ${row.id} left unchanged: file size ` +
          `${declaredSize} exceeds the ${TIFF_BACKFILL_MAX_BYTES}-byte ` +
          `conversion cap`,
      );
      await this._markTiffRowSkipped(db, row, 'image');
      return 'failed';
    }

    let adapter: IStorageAdapter;
    try {
      adapter = (
        await storage.resolveAdapterForFile(row, row.organizationId)
      ).adapter;
    } catch (e) {
      this._logger.warn(
        `Inline TIFF design asset ${row.id} left unchanged: could not resolve ` +
          `its storage adapter (${(e as Error).message.split('\n')[0]})`,
      );
      return 'failed';
    }

    let tiff: Buffer;
    try {
      tiff = await readStoredTiffCapped(
        adapter,
        row.path,
        TIFF_BACKFILL_MAX_BYTES,
      );
    } catch (e) {
      this._logger.warn(
        `Inline TIFF design asset ${row.id} left unchanged: ${
          (e as Error).message.split('\n')[0]
        }`,
      );
      if (e instanceof CappedStreamError) {
        await this._markTiffRowSkipped(db, row, 'image');
      }
      return 'failed';
    }

    let png: ConvertedPng;
    try {
      png = await convertTiffToPng(tiff);
    } catch (e) {
      this._logger.warn(
        `Inline TIFF design asset ${row.id} left unchanged: ${
          (e as Error).message.split('\n')[0]
        }`,
      );
      await this._markTiffRowSkipped(db, row, 'image');
      return 'failed';
    }

    let pngPath: string;
    try {
      pngPath = await adapter.writeBuffer(png.data, 'image/png');
    } catch (e) {
      this._logger.warn(
        `Inline TIFF design asset ${row.id} left unchanged: could not store ` +
          `the PNG (${(e as Error).message.split('\n')[0]})`,
      );
      return 'failed';
    }

    // Repoint the design documents BEFORE flipping the File row. The row's
    // `.tif` path is what keeps it in the scan, so a crash or failed repoint
    // after the row update would strand a converted row whose documents still
    // point at the old path, and no later boot would retry it.
    let repointed = { updated: 0, failed: 0 };
    try {
      repointed = await this.repointInlineTiffDesignDocs(
        db,
        row.path,
        pngPath,
      );
    } catch (e) {
      // No document was updated (the candidate query itself failed), so the
      // PNG we just stored is unreferenced.
      await this._removeTiffObject(adapter, pngPath, row.id, 'unreferenced PNG');
      this._logger.warn(
        `Inline TIFF design asset ${row.id} left unchanged: its design ` +
          `references could not be updated (${
            (e as Error).message.split('\n')[0]
          })`,
      );
      return 'failed';
    }

    if (repointed.failed > 0) {
      // Leave the row on its `.tif` path so the next boot retries it. A PNG
      // that no document points at yet would only leak, so drop that one.
      if (repointed.updated === 0) {
        await this._removeTiffObject(
          adapter,
          pngPath,
          row.id,
          'unreferenced PNG',
        );
      }
      this._logger.warn(
        `Inline TIFF design asset ${row.id} left unchanged: ${repointed.failed} ` +
          `design document(s) could not be repointed to ${pngPath}`,
      );
      return 'failed';
    }

    // The converted row dedupes by its PNG hash from now on, matching #1839's
    // store-time path, rather than carrying the hash of the old TIFF bytes.
    const pngHash = createHash('sha256').update(png.data).digest('hex');
    const nextMetadata = {
      ...metadataRecord(row.metadata),
      mime: 'image/png',
      designerInlineSha256: pngHash,
      originalTiffPath: row.path,
    };
    let count = 0;
    try {
      const identityOptions = await this.storedFileIdentityOptions(
        row.organizationId,
        {
          path: pngPath,
          thumbnail: row.thumbnail ?? null,
          metadata: nextMetadata as Prisma.JsonValue,
          storageProviderId: row.storageProviderId,
        },
        storage,
      );
      const result = await db.file.updateMany({
        where: {
          id: row.id,
          type: 'image',
          path: row.path,
          name: row.name,
          originalName: row.originalName,
          metadata:
            row.metadata === null
              ? { equals: Prisma.DbNull }
              : { equals: row.metadata as Prisma.InputJsonValue },
        },
        data: {
          path: pngPath,
          storageIdentityKeys: storedFileStorageIdentityKeys(
            row.organizationId,
            pngPath,
            row.thumbnail ?? null,
            generatedPosterUrlFromMetadata(nextMetadata),
            identityOptions,
            originalTiffPathFromMetadata(nextMetadata),
          ),
          name: pngName(row.name),
          originalName: pngName(row.originalName),
          fileSize: png.data.length,
          metadata: nextMetadata as Prisma.InputJsonValue,
        },
      });
      count = result.count;
    } catch (e) {
      await this._discardInlinePngIfUnreferenced(db, adapter, pngPath, row.id);
      this._logger.warn(
        `Inline TIFF design asset ${row.id} left unchanged: ${
          (e as Error).message.split('\n')[0]
        }`,
      );
      return 'failed';
    }

    if (count === 0) {
      // Another writer changed the row between our read and write. The
      // documents now point at the PNG, so keep it; the still-TIFF row makes
      // the next boot retry against the new row state.
      await this._discardInlinePngIfUnreferenced(db, adapter, pngPath, row.id);
      return 'failed';
    }

    // The old TIFF object is deliberately kept: an open Designer tab autosaves
    // the whole document and can write the old `.tif` path back after the
    // repoint. Deleting it would make that path 404 in the editor.
    return 'converted';
  }

  /**
   * Remove a PNG written by the inline-asset backfill only when no Designer
   * document references it; documents that already point at it must keep it.
   */
  private async _discardInlinePngIfUnreferenced(
    db: PrismaService,
    adapter: IStorageAdapter,
    pngPath: string,
    rowId: string,
  ) {
    if (await this.designerDocsReferencePath(db, pngPath)) return;
    await this._removeTiffObject(adapter, pngPath, rowId, 'orphaned PNG');
  }

  /**
   * Whether any live design, version snapshot or org template references the
   * given stored path. A failed check conservatively reports a reference so
   * callers keep the object rather than break a document.
   */
  private async designerDocsReferencePath(
    db: Pick<PrismaService, '$queryRaw'>,
    path: string,
  ): Promise<boolean> {
    try {
      const rows = await db.$queryRaw<Array<{ found: number }>>(
        Prisma.sql`
          SELECT 1 AS "found" FROM "Design"
            WHERE strpos("doc"::text, ${path}) > 0
          UNION ALL
          SELECT 1 AS "found" FROM "DesignVersion"
            WHERE strpos("doc"::text, ${path}) > 0
          UNION ALL
          SELECT 1 AS "found" FROM "DesignTemplate"
            WHERE strpos("doc"::text, ${path}) > 0
          LIMIT 1
        `,
      );
      return rows.length > 0;
    } catch (e) {
      this._logger.warn(
        `Inline TIFF design assets: could not check references to ${path} (${
          (e as Error).message.split('\n')[0]
        })`,
      );
      return true;
    }
  }

  /**
   * Replace the old inline-asset path with the converted PNG path everywhere a
   * Designer document references it. Covers live designs, version snapshots
   * and org templates; each document is compare-and-set on its `doc` JSON so a
   * concurrent save is never overwritten.
   *
   * A compare-and-set miss is retried: with `TIFF_CONVERSION_CONCURRENCY > 1`
   * two inline assets in the same document are repointed by two workers, so
   * the first write invalidates the second worker's snapshot. Re-reading and
   * re-applying (up to {@link DESIGN_REPOINT_ATTEMPTS}) converges instead of
   * leaving one asset's old path in the document forever. "Row gone" and
   * "nothing left to change" count as done, not as a failure.
   */
  private async repointInlineTiffDesignDocs(
    db: PrismaService,
    oldPath: string,
    newPath: string,
  ): Promise<{ updated: number; failed: number }> {
    const candidates = await db.$queryRaw<
      Array<{ kind: 'design' | 'designVersion' | 'designTemplate'; id: string }>
    >(
      Prisma.sql`
        SELECT 'design' AS "kind", "id" FROM "Design"
          WHERE strpos("doc"::text, ${oldPath}) > 0
        UNION ALL
        SELECT 'designVersion' AS "kind", "id" FROM "DesignVersion"
          WHERE strpos("doc"::text, ${oldPath}) > 0
        UNION ALL
        SELECT 'designTemplate' AS "kind", "id" FROM "DesignTemplate"
          WHERE strpos("doc"::text, ${oldPath}) > 0
      `,
    );

    let updated = 0;
    let failed = 0;
    for (const candidate of candidates) {
      const delegate: any =
        candidate.kind === 'design'
          ? db.design
          : candidate.kind === 'designVersion'
            ? db.designVersion
            : db.designTemplate;
      try {
        let done = false;
        for (
          let attempt = 0;
          attempt < DESIGN_REPOINT_ATTEMPTS && !done;
          attempt += 1
        ) {
          const row = await delegate.findUnique({
            where: { id: candidate.id },
            select: { id: true, doc: true },
          });
          // The document was deleted between the scan and this write.
          if (!row) {
            done = true;
            break;
          }
          const next = structuredClone(row.doc);
          // Already repointed by a concurrent worker (or never matched): done.
          if (!repointDesignerAssetSources(next, oldPath, newPath)) {
            done = true;
            break;
          }
          const result = await delegate.updateMany({
            where: {
              id: row.id,
              doc: { equals: row.doc as Prisma.InputJsonValue },
            },
            data: { doc: next as Prisma.InputJsonValue },
          });
          if (result.count > 0) {
            updated += 1;
            done = true;
          }
          // count === 0: a concurrent save/worker won; re-read and try again.
        }
        if (!done) failed += 1;
      } catch (e) {
        failed += 1;
        this._logger.warn(
          `Inline TIFF design ${candidate.kind} ${candidate.id} could not be ` +
            `repointed (${(e as Error).message.split('\n')[0]})`,
        );
      }
    }

    return { updated, failed };
  }

  /**
   * Mastodon-family providers have always stored favourites snapshots as the
   * canonical `favorites` metric, but `Post.lastLikes` only read
   * likes/reactions. The analytics sweep now resolves favourites, but it only
   * revisits the last 30 days, so older posts would keep an empty counter for
   * every consumer that reads the denormalized column. This one-off pass
   * recomputes the counter from already-stored snapshots — no provider calls —
   * and only fills posts whose `lastLikes` is still unset.
   */
  private async backfillMastodonFavouriteLikes(
    db: Pick<PrismaService, 'post' | 'postAnalyticsSnapshot'> = this.prisma,
  ) {
    const batchSize = 500;
    let cursor: string | undefined;
    let repaired = 0;

    for (;;) {
      const posts = await db.post.findMany({
        where: {
          lastLikes: null,
          ...(cursor ? { id: { gt: cursor } } : {}),
          integration: {
            providerIdentifier: { in: MASTODON_FAMILY_PROVIDERS },
          },
        },
        select: { id: true, lastLikes: true },
        orderBy: { id: 'asc' },
        take: batchSize,
      });

      if (posts.length === 0) {
        this._logger.log(
          `Mastodon favourites into post lastLikes: ${repaired} post(s) repaired`,
        );
        return;
      }

      const snapshots = await db.postAnalyticsSnapshot.findMany({
        where: {
          postId: { in: posts.map((post) => post.id) },
          metric: { in: POST_COUNTER_METRICS },
        },
        orderBy: { date: 'desc' },
        select: { postId: true, metric: true, value: true },
      });

      const latestByPost: Record<string, Record<string, number>> = {};
      for (const snapshot of snapshots) {
        const latest = (latestByPost[snapshot.postId] ??= {});
        if (!(snapshot.metric in latest)) {
          latest[snapshot.metric] = snapshot.value;
        }
      }

      for (const post of posts) {
        // A stored 0 is a valid counter; only fill posts that were never set.
        if (post.lastLikes !== null && post.lastLikes !== undefined) continue;
        const metrics = latestByPost[post.id];
        if (!metrics) continue;
        const { likes } = pickPostCounters(metrics);
        if (likes === undefined) continue;
        const { count } = await db.post.updateMany({
          where: { id: post.id, lastLikes: null },
          data: { lastLikes: likes },
        });
        repaired += count;
      }

      if (posts.length < batchSize) {
        this._logger.log(
          `Mastodon favourites into post lastLikes: ${repaired} post(s) repaired`,
        );
        return;
      }
      cursor = posts[posts.length - 1].id;
    }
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

  /**
   * Reconcile canonical storage-object identity keys for every File row (path,
   * thumbnail and metadata.generatedPosterUrl) so refused save-media cleanup
   * can use the bounded, indexed reference lookup. New rows are populated by
   * FileRepository. Rows missing the current schema marker include legacy rows
   * whose nonempty path/thumbnail-only keys predate poster identities, plus
   * rows written by an older replica during a rolling deploy; a
   * canonicalization failure writes a global unresolved marker so cleanup fails
   * closed across shared storage.
   *
   * Runs outside an interactive transaction on every boot: pages are read with
   * the partial stale-keys index, and each per-row compare-and-set updateMany
   * is its own short statement, so partial progress commits and the next boot
   * resumes from the rows still missing the marker.
   */
  private async storedFileIdentityOptions(
    orgId: string,
    row: {
      path: string | null;
      thumbnail?: string | null;
      metadata?: Prisma.JsonValue | null;
      storageProviderId?: string | null;
    },
    storage: StorageService | undefined = this._storage,
  ): Promise<StoredStorageIdentityOptions> {
    const primaryProviderId = row.storageProviderId ?? null;
    const poster = generatedPosterUrlFromMetadata(row.metadata);
    const originalTiffPath = originalTiffPathFromMetadata(row.metadata);
    const secondaryPaths = [
      ...new Set(
        [row.thumbnail, poster, originalTiffPath].filter(
          (path): path is string => typeof path === 'string' && !!path,
        ),
      ),
    ].filter((path) => path !== row.path);
    let owners = new Map<string, string | null>();
    let unresolvedIdentity = false;
    if (
      secondaryPaths.length &&
      typeof storage?.resolveStorageConfigIdsForPaths === 'function'
    ) {
      try {
        owners = await storage.resolveStorageConfigIdsForPaths(
          orgId,
          secondaryPaths,
        );
      } catch (err) {
        unresolvedIdentity = true;
        this._logger?.warn?.(
          `Could not resolve secondary storage owners in org ${orgId} during identity reconciliation; keeping unresolved guard: ${(err as Error)?.message}`,
        );
      }
    }
    const entryProvider = (path: string | null | undefined): string | null => {
      if (!path) return null;
      if (path === row.path) return primaryProviderId;
      return owners.has(path) ? owners.get(path) ?? null : primaryProviderId;
    };
    const providerIds = [
      ...new Set(
        [row.path, row.thumbnail, poster, originalTiffPath]
          .filter((path): path is string => typeof path === 'string' && !!path)
          .map((path) => entryProvider(path))
          .filter((id): id is string => typeof id === 'string' && !!id),
      ),
    ];
    let metadataMap = new Map<string, StorageConfigIdentityMetadata>();
    if (
      !unresolvedIdentity &&
      providerIds.length &&
      typeof storage?.getStorageIdentityMetadataForConfigs === 'function'
    ) {
      try {
        metadataMap = await storage.getStorageIdentityMetadataForConfigs(
          orgId,
          providerIds,
        );
      } catch (err) {
        unresolvedIdentity = true;
        this._logger?.warn?.(
          `Could not resolve storage identity metadata in org ${orgId} during identity reconciliation; keeping unresolved guard: ${(err as Error)?.message}`,
        );
      }
      if (
        !unresolvedIdentity &&
        providerIds.some((id) => !metadataMap.has(id))
      ) {
        unresolvedIdentity = true;
      }
    }
    if (unresolvedIdentity) {
      return { unresolved: true };
    }
    let storagePrefixes: string[] | undefined;
    if (
      secondaryPaths.length &&
      typeof storage?.getOrgStoragePublicPrefixes === 'function'
    ) {
      try {
        const prefixes = await storage.getOrgStoragePublicPrefixes(orgId);
        if (Array.isArray(prefixes)) storagePrefixes = prefixes;
      } catch (err) {
        this._logger?.warn?.(
          `Could not resolve storage prefixes in org ${orgId} during identity reconciliation: ${(err as Error)?.message}`,
        );
      }
    }
    const makeOptions = (
      providerId: string | null,
    ): StoredStorageObjectIdentityOptions => {
      const config = providerId ? metadataMap.get(providerId) ?? null : null;
      return {
        storageProviderId: providerId,
        storageConfig: config,
        ...(providerId
          ? {
              flatKey: storageProviderTypeUsesFlatKey(
                config?.type,
                providerId,
              ),
            }
          : {}),
      };
    };
    const objectOptions = new Map<string, StoredStorageObjectIdentityOptions>();
    if (row.path && typeof row.path === 'string') {
      objectOptions.set(row.path, makeOptions(primaryProviderId));
    }
    for (const path of secondaryPaths) {
      objectOptions.set(path, makeOptions(entryProvider(path)));
    }
    return {
      ...makeOptions(primaryProviderId),
      objectOptions,
      ...(storagePrefixes ? { storagePrefixes } : {}),
    };
  }

  /**
   * Periodic (retention-sweep) reconciliation for File rows missing the
   * current storage-identity schema marker. Same idempotent paging as the boot
   * step; returns the number of rows whose identities were rewritten.
   */
  async reconcileFileStorageIdentityKeys(): Promise<number> {
    return this.backfillFileStorageIdentityKeys();
  }

  private async backfillFileStorageIdentityKeys(
    db: Pick<PrismaService, 'file'> &
      Partial<Pick<PrismaService, '$queryRaw'>> = this.prisma,
  ) {
    const BATCH_SIZE = 500;
    let healed = 0;
    const marker = Prisma.raw(
      `ARRAY['${STORAGE_IDENTITY_KEYS_SCHEMA_KEY.replace(/'/g, "''")}']::text[]`,
    );
    let cursor: string | undefined;
    for (;;) {
      const rows =
        typeof db.$queryRaw === 'function'
          ? await db.$queryRaw<
              Array<{
                id: string;
                organizationId: string;
                path: string;
                thumbnail: string | null;
                metadata: Prisma.JsonValue | null;
                storageProviderId: string | null;
              }>
            >`
              SELECT "id", "organizationId", "path", "thumbnail", "metadata", "storageProviderId"
              FROM "File"
              WHERE NOT ("storageIdentityKeys" @> ${marker})
              ${cursor ? Prisma.sql`AND "id" > ${cursor}` : Prisma.empty}
              ORDER BY "id" ASC
              LIMIT ${BATCH_SIZE}
            `
          : await db.file.findMany({
              where: {
                NOT: {
                  storageIdentityKeys: { has: STORAGE_IDENTITY_KEYS_SCHEMA_KEY },
                },
                ...(cursor ? { id: { gt: cursor } } : {}),
              },
              orderBy: { id: 'asc' },
              take: BATCH_SIZE,
              select: {
                id: true,
                organizationId: true,
                path: true,
                thumbnail: true,
                metadata: true,
                storageProviderId: true,
              },
            });
      if (!rows.length) break;
      for (const row of rows) {
        const identityOptions = await this.storedFileIdentityOptions(
          row.organizationId,
          row,
        );
        // updateMany: a row deleted between the read and the write must not
        // throw P2025 and roll the whole step back on every boot. The marker
        // predicate keeps the write a compare-and-set if another pass or a
        // concurrent replica already refreshed the row.
        const updated = await db.file.updateMany({
          where: {
            id: row.id,
            NOT: {
              storageIdentityKeys: { has: STORAGE_IDENTITY_KEYS_SCHEMA_KEY },
            },
          },
          data: {
            storageIdentityKeys: storedFileStorageIdentityKeys(
              row.organizationId,
              row.path,
              row.thumbnail,
              generatedPosterUrlFromMetadata(row.metadata),
              identityOptions,
              originalTiffPathFromMetadata(row.metadata),
            ),
          },
        });
        healed += (updated as { count?: number } | undefined)?.count ?? 0;
      }
      if (rows.length < BATCH_SIZE) break;
      cursor = rows[rows.length - 1].id;
    }
    return healed;
  }

  /**
   * Materialize staged per-recipient NotificationDelivery rows for legacy /
   * transition Notifications rows (base writers leave recipientScoped false,
   * and pre-upgrade rows have no delivery table rows). Keeps the pre-fix
   * visibility: org-wide rows go to every current organization member, targeted
   * rows only to their addressee. Existing legacy NotificationRead markers
   * (readAt and per-user deletedAt) are copied into the delivery row so read and
   * delete state survives. Only legacy rows are selected: a recipientScoped row
   * is never expanded again (one whose deliveries were all cascade-deleted
   * stays hidden), and a stale targetUserId whose User row no longer exists is
   * skipped while the row is still flipped so it stops matching on later boots.
   * This makes every boot a cheap no-op after convergence. Runs outside an
   * interactive transaction: each page is independent and
   * createMany(skipDuplicates) + updateMany make partial progress safe to
   * resume.
   */
  private async backfillNotificationDeliveries(
    db: Pick<
      PrismaService,
      | 'notifications'
      | 'userOrganization'
      | 'notificationRead'
      | 'notificationDelivery'
      | 'user'
    > = this.prisma,
  ) {
    const BATCH_SIZE = 200;
    let cursor: string | undefined;
    for (;;) {
      const rows = await db.notifications.findMany({
        where: {
          recipientScoped: false,
          ...(cursor ? { id: { gt: cursor } } : {}),
        },
        orderBy: { id: 'asc' },
        take: BATCH_SIZE,
        select: {
          id: true,
          organizationId: true,
          targetUserId: true,
        },
      });
      if (!rows.length) break;

      const ids = rows.map((row) => row.id);
      const orgIds = [...new Set(rows.map((row) => row.organizationId))];
      const [memberships, legacyReads] = await Promise.all([
        db.userOrganization.findMany({
          where: { organizationId: { in: orgIds } },
          select: { organizationId: true, userId: true },
        }),
        db.notificationRead.findMany({
          where: { notificationId: { in: ids } },
          select: {
            notificationId: true,
            userId: true,
            readAt: true,
            deletedAt: true,
          },
        }),
      ]);

      const membersByOrg = new Map<string, string[]>();
      for (const membership of memberships) {
        const list = membersByOrg.get(membership.organizationId) ?? [];
        list.push(membership.userId);
        membersByOrg.set(membership.organizationId, list);
      }
      const readByKey = new Map<
        string,
        { readAt: Date | null; deletedAt: Date | null }
      >();
      for (const read of legacyReads) {
        readByKey.set(`${read.notificationId}:${read.userId}`, {
          readAt: read.readAt ?? null,
          deletedAt: read.deletedAt ?? null,
        });
      }

      const candidateUserIdsByRow = new Map<string, string[]>();
      const candidateUserIds = new Set<string>();
      for (const row of rows) {
        const userIds = [
          ...new Set(
            row.targetUserId
              ? [row.targetUserId]
              : membersByOrg.get(row.organizationId) ?? []
          ),
        ];
        candidateUserIdsByRow.set(row.id, userIds);
        for (const userId of userIds) candidateUserIds.add(userId);
      }
      // targetUserId is a plain scalar (no foreign key), so a deleted member can
      // still be referenced by a legacy row. Skip missing users: inserting a
      // delivery for one would violate NotificationDelivery_userId_fkey and
      // abort the whole batch on every boot.
      const existingUserIds = new Set(
        memberships.map((membership) => membership.userId)
      );
      if (candidateUserIds.size > 0) {
        const userDelegate = (db as Partial<Pick<PrismaService, 'user'>>).user;
        if (userDelegate?.findMany) {
          const existingUsers = await userDelegate.findMany({
            where: { id: { in: [...candidateUserIds] } },
            select: { id: true },
          });
          for (const user of existingUsers) existingUserIds.add(user.id);
        }
      }

      const deliveries: {
        notificationId: string;
        userId: string;
        readAt: Date | null;
        deletedAt: Date | null;
      }[] = [];
      for (const row of rows) {
        for (const userId of candidateUserIdsByRow.get(row.id) ?? []) {
          if (!existingUserIds.has(userId)) continue;
          const legacy = readByKey.get(`${row.id}:${userId}`);
          deliveries.push({
            notificationId: row.id,
            userId,
            readAt: legacy?.readAt ?? null,
            deletedAt: legacy?.deletedAt ?? null,
          });
        }
      }

      if (deliveries.length > 0) {
        await db.notificationDelivery.createMany({
          data: deliveries,
          skipDuplicates: true,
        });
      }
      // Flip the flag only after the delivery rows are in place so a crash
      // between the two writes leaves the row matched by the next boot.
      await db.notifications.updateMany({
        where: { id: { in: ids } },
        data: { recipientScoped: true },
      });

      if (rows.length < BATCH_SIZE) break;
      cursor = rows[rows.length - 1].id;
    }
  }

  /**
   * The agent design tool used to save its rendered previews through
   * FileService.saveFile without the `internal: 'design-preview'` stamp, so
   * each run added a visible `design-preview-<timestamp>.png` to the user's
   * Files library. Stamp those legacy rows as internal; new previews are
   * written through DesignPreviewService, which sets the marker itself.
   */
  private async backfillAgentDesignPreviews(
    db: Pick<PrismaService, 'file'> = this.prisma,
  ) {
    let cursor: string | undefined;
    let stamped = 0;
    for (;;) {
      // Only the agent tool's own output: it wrote `name` and `originalName` as
      // the same generated `design-preview-<timestamp>.png`. Storage adapters
      // rewrite `name` on upload but preserve the user's `originalName`, so a
      // user re-uploading such a file (or naming a file that way) must not match.
      const rows = await db.file.findMany({
        where: {
          deletedAt: null,
          type: 'image',
          metadata: { path: ['internal'], equals: Prisma.AnyNull },
          name: { startsWith: 'design-preview-' },
          ...(cursor ? { id: { gt: cursor } } : {}),
        },
        select: { id: true, name: true, originalName: true, metadata: true },
        orderBy: { id: 'asc' },
        take: BACKFILL_BATCH_SIZE,
      });
      if (!rows.length) break;

      for (const row of rows) {
        if (
          !/^design-preview-\d+\.png$/.test(row.name) ||
          row.originalName !== row.name
        ) {
          continue;
        }
        const metadata =
          typeof row.metadata === 'object' &&
          row.metadata !== null &&
          !Array.isArray(row.metadata)
            ? { ...(row.metadata as Record<string, unknown>) }
            : {};
        metadata.internal = 'design-preview';
        // updateMany: a row deleted between the read and the write must not
        // throw P2025 and abort the scan; each short write commits on its own.
        const { count } = await db.file.updateMany({
          where: { id: row.id, deletedAt: null },
          data: { metadata: metadata as Prisma.InputJsonValue },
        });
        stamped += count;
      }

      if (rows.length < BACKFILL_BATCH_SIZE) break;
      cursor = rows[rows.length - 1].id;
    }
    if (stamped) {
      this._logger.log(
        `agent design preview visibility: ${stamped} file(s) marked internal`,
      );
    }
  }

  /**
   * Load storage configs and build the path resolver. Only organizations that
   * own at least one non-LOCAL config can carry BYO provenance, so platform-only
   * deployments skip the File scan entirely. LOCAL configs of those organizations
   * are still passed through: under an S3 platform base they identify the
   * distinct local-disk backend that matchesProvider() must recognize.
   */
  private async _fileStorageProvenanceContext(
    db: Pick<PrismaService, 'storageProviderConfig'>,
  ) {
    const configs = await db.storageProviderConfig.findMany({
      select: {
        id: true,
        organizationId: true,
        type: true,
        publicUrl: true,
        bucket: true,
        region: true,
        endpoint: true,
      },
    });
    const byoConfigs = configs.filter(
      (config) => config.type !== StorageProviderType.LOCAL,
    );
    if (!byoConfigs.length) return null;
    const organizationIds = [
      ...new Set(byoConfigs.map((config) => config.organizationId)),
    ];
    const organizationIdSet = new Set(organizationIds);
    const resolve = createStorageProvenanceResolver(
      configs.filter((config) => organizationIdSet.has(config.organizationId)),
      getPlatformStorageConfig(),
      process.env.FRONTEND_URL || '',
    );
    return { organizationIds, resolve };
  }

  /**
   * KAN-1171/KAN-2823: one-time full pass that corrects wrong folder-derived
   * `File.storageProviderId` values (e.g. generated media written to platform
   * storage while filed under a BYO mount). Rewrites a non-NULL value only when
   * the stored path resolves to a different owner and does not also match the
   * current provider's own prefix. Scoped to organizations with a non-LOCAL
   * storage config; paged outside a transaction with a compare-and-set per row.
   */
  private async repairFileStorageProvenance(
    db: Pick<PrismaService, 'file' | 'storageProviderConfig'> = this.prisma,
  ) {
    const context = await this._fileStorageProvenanceContext(db);
    if (!context) return;
    const { organizationIds, resolve } = context;

    const batchSize = 500;
    let cursor: string | undefined;
    for (;;) {
      const rows = await db.file.findMany({
        where: {
          storageProviderId: { not: null },
          organizationId: { in: organizationIds },
          ...(cursor ? { id: { gt: cursor } } : {}),
        },
        select: {
          id: true,
          organizationId: true,
          path: true,
          storageProviderId: true,
        },
        orderBy: { id: 'asc' },
        take: batchSize,
      });
      if (!rows.length) break;

      for (const row of rows) {
        if (row.storageProviderId === null) continue;
        const resolved = resolve(row.organizationId, row.path);
        if (resolved === undefined || resolved === row.storageProviderId) continue;
        if (
          resolve.matchesProvider(
            row.organizationId,
            row.path,
            row.storageProviderId,
          )
        ) {
          continue;
        }
        // Compare-and-set on the provenance value we read: a row deleted or
        // given new provenance since the page was read is skipped, and
        // updateMany never throws P2025 when the row is gone.
        await db.file.updateMany({
          where: { id: row.id, storageProviderId: row.storageProviderId },
          data: { storageProviderId: resolved },
        });
      }

      cursor = rows[rows.length - 1].id;
      if (rows.length < batchSize) break;
    }
  }

  /**
   * KAN-1171/KAN-2743: repair legacy/rolling-deploy `File.storageProviderId`
   * from the file's stored path (rewritten by every move) against each storage
   * config's public URL / bucket plus the platform prefixes.
   *
   * Only rows whose provenance is still NULL are selected (using the
   * `File_storageProviderId_idx` index), limited to organizations that own a
   * non-LOCAL storage config, and the scan runs on every boot. Rows written by
   * a v1.x replica during a rolling deploy get NULL and are healed on the next
   * boot; rows that already carry a provenance value are never rewritten here.
   * Unmatched paths, paths that resolve to the platform base (NULL, matching
   * the row's current provider), and paths matching the current provider's own
   * prefix are left untouched. Idempotent. Includes trashed rows: `restore`
   * puts them back into use and permanent delete removes their object, both
   * through the provenance column.
   */
  private async backfillFileStorageProvenance(
    db: Pick<PrismaService, 'file' | 'storageProviderConfig'> = this.prisma,
  ) {
    const context = await this._fileStorageProvenanceContext(db);
    if (!context) return;
    const { organizationIds, resolve } = context;

    const batchSize = 500;
    let cursor: string | undefined;
    for (;;) {
      const rows = await db.file.findMany({
        where: {
          storageProviderId: null,
          organizationId: { in: organizationIds },
          ...(cursor ? { id: { gt: cursor } } : {}),
        },
        select: {
          id: true,
          organizationId: true,
          path: true,
          storageProviderId: true,
        },
        orderBy: { id: 'asc' },
        take: batchSize,
      });
      if (!rows.length) break;

      for (const row of rows) {
        // The query is NULL-only; guard anyway so a stale page or mock can
        // never overwrite provenance that is already populated (including a
        // folder-derived value that also matches this path).
        if (row.storageProviderId !== null) continue;
        const resolved = resolve(row.organizationId, row.path);
        if (resolved === undefined || resolved === row.storageProviderId) continue;
        if (resolve.matchesProvider(row.organizationId, row.path, null)) {
          continue;
        }
        // Compare-and-set on the provenance value we read: a row deleted or
        // given provenance since the page was read is skipped, and updateMany
        // never throws P2025 when the row is gone.
        await db.file.updateMany({
          where: { id: row.id, storageProviderId: null },
          data: { storageProviderId: resolved },
        });
      }

      cursor = rows[rows.length - 1].id;
      if (rows.length < batchSize) break;
    }
  }
}
