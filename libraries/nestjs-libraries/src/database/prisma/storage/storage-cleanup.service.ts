import { Injectable, Logger } from '@nestjs/common';
import { Prisma, StorageProviderType } from '@prisma/client';
import { StorageCleanupRepository } from './storage-cleanup.repository';
import { FileRepository } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.repository';
import {
  canonicalizeStoredStorageObjectPath,
  generatedPosterUrlFromMetadata,
  storageObjectCandidateFlatKeyScopes,
  storageObjectIdentityKeys,
  unresolvedStorageIdentityKey,
} from '@postmill-ai/nestjs-libraries/database/prisma/file/storage-object-path';
import { isStorageObjectAlreadyAbsent } from './storage-object-absence';
import { StorageObjectSnapshot, StorageService } from './storage.service';
import { storagePathForLog } from '../file/file.service';
import { redactErrorForTelemetry } from '@postmill-ai/nestjs-libraries/utils/url-redaction';

type StorageCleanupTarget = {
  path: string;
  providerId?: string | null;
  base?: boolean;
  fileId?: string;
  /**
   * Secondary objects (thumbnail, generated poster) may still live on the
   * source provider after a cross-provider move repointed the row's primary
   * path and storageProviderId. Resolve their owner from the path itself before
   * falling back to the row's provenance.
   */
  resolveProviderByPath?: boolean;
};

/**
 * Every stored object a File row owns: its primary path, separately stored
 * thumbnail, and rendered generated poster. The primary path uses the row's
 * own storageProviderId (null = platform base), never its current folder;
 * secondary objects resolve their owning provider from their path because
 * cross-provider moves copy only the primary path.
 */
function fileStorageTargets(file: {
  id: string;
  path: string;
  thumbnail?: string | null;
  metadata?: unknown;
  storageProviderId?: string | null;
}): StorageCleanupTarget[] {
  const providerId = file.storageProviderId ?? null;
  const base = !providerId;
  const generatedPosterUrl = generatedPosterUrlFromMetadata(file.metadata);
  const targets: StorageCleanupTarget[] = [];
  const seen = new Set<string>();
  for (const path of [file.path, file.thumbnail, generatedPosterUrl]) {
    if (typeof path !== 'string' || !path || seen.has(path)) continue;
    seen.add(path);
    targets.push({
      path,
      providerId,
      base,
      fileId: file.id,
      ...(path === file.path ? {} : { resolveProviderByPath: true }),
    });
  }
  return targets;
}

type PendingTask = {
  id: string;
  organizationId: string;
  dedupeKey: string;
  path: string;
  baseStorage: boolean;
  providerType: StorageProviderType;
  providerVersion: string;
  credentials: string | null;
  region: string | null;
  bucket: string | null;
  endpoint: string | null;
  publicUrl: string | null;
  attempts: number;
};

/** One batch of due retry rows. */
const BATCH_SIZE = 50;
/** Bound a single daily sweep at BATCH_SIZE * MAX_BATCHES_PER_RUN objects. */
const MAX_BATCHES_PER_RUN = 10;
const BASE_BACKOFF_SECONDS = 30;
/**
 * The retention sweep runs once a day, so the backoff cap has to outlast a day
 * or a permanently failing row is due first on every run. Seven days also keeps
 * a provider outage from turning the queue into a tight retry loop.
 */
const MAX_BACKOFF_SECONDS = 7 * 24 * 60 * 60;

const safeError = (error: unknown): string =>
  (redactErrorForTelemetry(error, 300) || 'Storage removal failed')
    .replace(/data:\S+/gi, '[data]')
    .replace(/v2:\S+/gi, '[encrypted]')
    .replace(/\s+/g, ' ')
    .slice(0, 300);

const snapshotOfTask = (task: PendingTask): StorageObjectSnapshot => ({
  organizationId: task.organizationId,
  baseStorage: task.baseStorage,
  type: task.providerType,
  version: task.providerVersion,
  credentials: task.credentials,
  region: task.region,
  bucket: task.bucket,
  endpoint: task.endpoint,
  publicUrl: task.publicUrl,
});

export type StorageCleanupQueueResult = {
  queued: number;
  unreachable: string[];
};

export type StorageCleanupResult = {
  removed: number;
  pending: number;
};

export type StorageCleanupRetryResult = {
  removed: number;
  remaining: number;
};

/**
 * Erases the bytes behind organization-owned rows (KAN-1168).
 *
 * The GDPR erasure transaction hard-deletes the File / TemplateStoreSubmission
 * rows that identify storage objects, so the objects have to be discovered and
 * recorded while those rows still exist. `queueOrganizationObjects` writes the
 * durable `StorageCleanupTask` rows inside the teardown transaction: a rollback
 * discards them with the organization, a commit leaves an actionable record.
 * The caller removes those objects *after* commit; anything that fails stays in
 * the queue and the retention sweep keeps retrying with the provider's
 * encrypted credentials.
 */
@Injectable()
export class StorageCleanupService {
  private readonly _logger = new Logger(StorageCleanupService.name);

  constructor(
    private readonly _repository: StorageCleanupRepository,
    private readonly _storage: StorageService,
    private readonly _fileRepository: FileRepository,
  ) {}

  /**
   * Record every object owned by `orgId` before the teardown deletes the rows
   * that identify it. Must run inside the caller's transaction, before File /
   * TemplateStoreSubmission / StorageProviderConfig deletes.
   *
   * A snapshot failure (deleted config, undecryptable credentials) only skips
   * that target: it is reported back and logged, but it must never abort the
   * erasure and leave the organization undeletable.
   */
  async queueOrganizationObjects(
    tx: Prisma.TransactionClient,
    orgId: string,
  ): Promise<StorageCleanupQueueResult> {
    const [files, submissions] = await Promise.all([
      this._repository.findOrganizationFiles(orgId, tx),
      this._repository.findOrganizationSubmissions(orgId, tx),
    ]);

    const fileIds = new Set(files.map((file) => file.id));
    const targets: StorageCleanupTarget[] = files.flatMap((file) =>
      fileStorageTargets(file),
    );

    for (const submission of submissions) {
      if (submission.archivePath) {
        targets.push({ path: submission.archivePath, base: true });
      }
      const renders = Array.isArray(submission.renders)
        ? (submission.renders as Array<Record<string, unknown>>)
        : [];
      for (const render of renders) {
        const storagePath =
          typeof render.storagePath === 'string' ? render.storagePath : null;
        if (!storagePath) continue;
        const providerId =
          typeof render.storageProviderId === 'string'
            ? render.storageProviderId
            : null;
        if (providerId) {
          targets.push({ path: storagePath, providerId });
        } else if (
          typeof render.fileId !== 'string' ||
          !fileIds.has(render.fileId)
        ) {
          // A render with no live File row and no recorded provider was written
          // through the org's base adapter (a live File row is already covered
          // by its folder-aware target above).
          targets.push({ path: storagePath, base: true });
        }
      }
    }

    const pathOwnedTargets = targets.filter(
      (target) => target.resolveProviderByPath
    );
    const failedResolution = new Set<StorageCleanupTarget>();
    if (pathOwnedTargets.length) {
      const resolver = (this._storage as unknown as {
        resolveStorageConfigIdsForPaths?: (
          orgId: string,
          filePaths: readonly string[]
        ) => Promise<Map<string, string | null>>;
      }).resolveStorageConfigIdsForPaths;
      if (typeof resolver === 'function') {
        try {
          const resolved = await resolver.call(
            this._storage,
            orgId,
            [...new Set(pathOwnedTargets.map((target) => target.path))]
          );
          for (const target of pathOwnedTargets) {
            if (!resolved.has(target.path)) continue;
            const configId = resolved.get(target.path) ?? null;
            target.providerId = configId;
            target.base = !configId;
          }
        } catch (error) {
          for (const target of pathOwnedTargets) failedResolution.add(target);
          this._logger.warn(
            `Organization ${orgId}: could not resolve storage owners for secondary objects; skipping ${pathOwnedTargets.length} object(s) (${safeError(error)})`
          );
        }
      }
    }

    const tasks: Prisma.StorageCleanupTaskCreateManyInput[] = [];
    const unreachable: string[] = [];
    const seen = new Set<string>();
    // This loop runs inside the teardown transaction, so resolve each folder /
    // provider / base adapter once instead of once per file. Otherwise a large
    // media library repeats the same queries and can exceed the transaction
    // timeout, making the organization undeletable.
    const snapshots = new Map<string, Promise<StorageObjectSnapshot>>();

    for (const target of targets) {
      if (failedResolution.has(target)) {
        unreachable.push(target.path);
        continue;
      }
      let snapshot: StorageObjectSnapshot;
      try {
        const snapshotKey = this._snapshotCacheKey(target);
        let pending = snapshots.get(snapshotKey);
        if (!pending) {
          pending = this._snapshotForTarget(orgId, target);
          snapshots.set(snapshotKey, pending);
        }
        snapshot = await pending;
      } catch (error) {
        unreachable.push(target.path);
        this._logger.warn(
          `Organization ${orgId}${target.fileId ? ` file=${target.fileId}` : ''}: could not resolve the storage adapter for ${storagePathForLog(target.path)}; object was not queued (${safeError(error)})`,
        );
        continue;
      }

      const dedupeKey = this._dedupeKey(snapshot, target.path);
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      tasks.push({
        organizationId: snapshot.organizationId,
        dedupeKey,
        path: target.path,
        baseStorage: snapshot.baseStorage,
        providerType: snapshot.type,
        providerVersion: snapshot.version,
        credentials: snapshot.credentials,
        region: snapshot.region,
        bucket: snapshot.bucket,
        endpoint: snapshot.endpoint,
        publicUrl: snapshot.publicUrl,
      });
    }

    const queued = await this._repository.createTasks(tasks, tx);
    if (queued) {
      this._logger.log(
        `Organization ${orgId}: queued ${queued} storage object(s) for removal`,
      );
    }
    if (unreachable.length) {
      this._logger.warn(
        `Organization ${orgId}: ${unreachable.length} storage object(s) could not be queued because their adapter was unreachable`,
      );
    }
    return { queued, unreachable };
  }

  /**
   * Remove the objects queued for one organization immediately after its
   * teardown commits. A removal failure leaves the durable task behind for the
   * retention sweep; it never rolls the erasure back.
   */
  async processOrganizationTasks(orgId: string): Promise<StorageCleanupResult> {
    const tasks = (await this._repository.findOrganizationTasks(
      orgId,
    )) as PendingTask[];
    return this._processTasks(tasks);
  }

  /**
   * Retry durable cleanup rows. Missing objects count as success; transient
   * failures back off exponentially and remain queued for the next sweep.
   *
   * A run drains up to MAX_BATCHES_PER_RUN batches (not just one) so a large
   * erasure or an outage backlog can make progress; the bound keeps a single
   * daily job from running unbounded.
   */
  async processPending(
    limit = BATCH_SIZE,
    maxBatches = MAX_BATCHES_PER_RUN,
  ): Promise<StorageCleanupRetryResult> {
    const now = new Date();
    let removed = 0;

    for (let batch = 0; batch < maxBatches; batch++) {
      const tasks = (await this._repository.findPending(
        now,
        limit,
      )) as PendingTask[];
      if (!tasks.length) break;

      const result = await this._processTasks(tasks);
      removed += result.removed;
      if (tasks.length < limit) break;
    }

    const remaining = await this._repository.countAll();
    return { removed, remaining };
  }

  private async _processTasks(
    tasks: PendingTask[],
  ): Promise<StorageCleanupResult> {
    let removed = 0;
    for (const task of tasks) {
      if (await this._removeTask(task)) removed++;
    }
    return { removed, pending: tasks.length - removed };
  }

  private async _removeTask(task: PendingTask): Promise<boolean> {
    try {
      if (await this._isReferencedByAnotherRow(task)) {
        await this._repository.deleteTask(task.id);
        this._logger.log(
          `Storage cleanup ${task.id} (${storagePathForLog(task.path)}) completed without deleting bytes: another File row still references the object`,
        );
        return true;
      }
      await this._storage.removeObjectForSnapshot(
        snapshotOfTask(task),
        task.path,
      );
      await this._repository.deleteTask(task.id);
      return true;
    } catch (error) {
      if (isStorageObjectAlreadyAbsent(error)) {
        await this._repository.deleteTask(task.id);
        return true;
      }
      const delay = Math.min(
        MAX_BACKOFF_SECONDS,
        BASE_BACKOFF_SECONDS * 2 ** Math.min(task.attempts, 20),
      );
      const updated = await this._repository.markFailed(
        task.id,
        safeError(error),
        new Date(Date.now() + delay * 1000),
      );
      if (updated === 0) {
        // Another worker already completed and deleted this task while this
        // attempt was failing; treat it as processed instead of aborting.
        return true;
      }
      this._logger.warn(
        `Storage cleanup ${task.id} (${storagePathForLog(task.path)}) failed; retrying in ${delay}s: ${safeError(error)}`,
      );
      return false;
    }
  }

  /**
   * Shared custom-bucket public URLs mean two organizations can mount the same
   * object path, while another row can also own the same bytes as its
   * thumbnail or generated poster. The File index stores canonical identity
   * keys for all three references across every organization, so resolve the
   * task path to the same identities and fail closed (keep the task queued) if
   * the lookup itself errors.
   */
  private async _isReferencedByAnotherRow(task: PendingTask): Promise<boolean> {
    const canonicalPath = canonicalizeStoredStorageObjectPath(task.path);
    // Only org-mounted flat-key adapters (non-base S3-family/R2/MediaLocker)
    // resolve objects by basename. Platform local/S3 and LOCAL configs keep the
    // tenant/path-relative key, so a basename from another namespace must never
    // match. Flat-key candidates are scoped to the concrete bucket/endpoint
    // from the task snapshot (not the bare origin) so two buckets sharing one
    // endpoint origin never alias; directory aliases within the same bucket
    // still match.
    const usesFlatKey =
      !task.baseStorage && task.providerType !== StorageProviderType.LOCAL;
    const candidatePath = canonicalPath ?? task.path;
    let bucket = task.bucket ?? null;
    let endpoint = task.endpoint ?? null;
    let pathOrigin: string | null = null;
    if (/^https?:\/\//i.test(candidatePath)) {
      try {
        const parsed = new URL(candidatePath);
        pathOrigin = parsed.origin;
        const segments = parsed.pathname.split('/').filter(Boolean);
        if (!bucket && segments.length >= 2) {
          bucket = decodeURIComponent(segments[0]);
          if (!endpoint && !task.publicUrl && !task.region) {
            endpoint = pathOrigin;
          }
        }
        if (bucket && !endpoint && !task.publicUrl && !task.region) {
          endpoint = pathOrigin;
        }
      } catch {
        // Leave the snapshot metadata as provided; canonical identities still
        // include the exact path.
      }
    }
    const identityKeys = new Set<string>([
      ...storageObjectIdentityKeys(task.path, [], task.organizationId, {
        flatKey: usesFlatKey,
        resolveDotSegments: true,
        flatKeyScopes: usesFlatKey
          ? storageObjectCandidateFlatKeyScopes(candidatePath, null, {
              type: task.providerType,
              bucket,
              endpoint,
              publicUrl: task.publicUrl,
              region: task.region,
            })
          : undefined,
      }),
      unresolvedStorageIdentityKey(),
    ]);
    if (canonicalPath) {
      identityKeys.add(`path:${canonicalPath}`);
    }

    const rawPaths = new Set<string>([task.path]);
    if (canonicalPath) {
      rawPaths.add(canonicalPath);
    }

    const referenced = await this._fileRepository.findStorageReference({
      identityKeys: [...identityKeys],
      rawPaths: [...rawPaths],
    });
    if (!referenced) return false;
    if (!referenced.matched) {
      // A stale identity marker or an uncanonicalizable File row anywhere is a
      // conservative guard, not proof that this object is still referenced.
      // Keep the durable task queued so bytes are deleted once reconciliation
      // heals the guard instead of permanently dropping the erasure work.
      // Narrow with `in` rather than the discriminated union because the
      // backend build compiles with strictNullChecks=false (KAN-2413).
      const guard = 'guard' in referenced ? referenced.guard : 'unknown';
      throw new Error(
        `storage reference lookup guarded by ${guard} row; retrying after identity reconciliation`
      );
    }
    return true;
  }

  private _snapshotForTarget(
    orgId: string,
    target: StorageCleanupTarget,
  ): Promise<StorageObjectSnapshot> {
    if (target.providerId) {
      return this._storage.snapshotForConfig(target.providerId, orgId);
    }
    return Promise.resolve(this._storage.snapshotForBase(orgId));
  }

  private _snapshotCacheKey(target: StorageCleanupTarget): string {
    if (target.providerId) return `config:${target.providerId}`;
    return 'base';
  }

  private _dedupeKey(snapshot: StorageObjectSnapshot, path: string): string {
    return [
      snapshot.organizationId,
      snapshot.baseStorage ? 'base' : 'config',
      snapshot.type,
      snapshot.bucket ?? '',
      snapshot.endpoint ?? '',
      path,
    ].join('|');
  }
}
