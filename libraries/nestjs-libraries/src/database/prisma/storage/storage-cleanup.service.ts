import { Injectable, Logger } from '@nestjs/common';
import { StorageProviderType } from '@prisma/client';
import { StorageCleanupRepository } from './storage-cleanup.repository';
import { StorageObjectSnapshot, StorageService } from './storage.service';

type StorageCleanupTarget = {
  path: string;
  folderId?: string | null;
  providerId?: string | null;
  base?: boolean;
};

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

const BATCH_SIZE = 50;

const isMissingObjectError = (error: unknown): boolean => {
  const cause = error as {
    code?: string;
    name?: string;
    statusCode?: number | string;
    $metadata?: { httpStatusCode?: number };
    message?: string;
  };
  return (
    cause?.code === 'ENOENT' ||
    cause?.code === 'NoSuchKey' ||
    cause?.code === 'NotFound' ||
    cause?.name === 'NoSuchKey' ||
    cause?.name === 'NotFound' ||
    Number(cause?.statusCode ?? cause?.$metadata?.httpStatusCode) === 404 ||
    /not found|does not exist|no such key|ENOENT|\bHTTP 404\b/i.test(
      String(cause?.message || ''),
    )
  );
};

const safeError = (error: unknown): string =>
  ((error as Error)?.message || 'Storage removal failed')
    .replace(/https?:\/\/\S+/gi, '[url]')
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

/**
 * Erases the bytes behind organization-owned rows (KAN-1168).
 *
 * The GDPR erasure transaction hard-deletes the File / TemplateStoreSubmission
 * rows that identify storage objects, so object removal has to happen first.
 * Anything that cannot be removed is written to StorageCleanupTask — a durable
 * row that deliberately outlives the organization — and the retention sweep
 * keeps retrying it with the provider's encrypted credentials.
 */
@Injectable()
export class StorageCleanupService {
  private readonly _logger = new Logger(StorageCleanupService.name);

  constructor(
    private readonly _repository: StorageCleanupRepository,
    private readonly _storage: StorageService,
  ) {}

  async eraseOrganizationObjects(
    orgId: string,
  ): Promise<{ removed: number; pending: number }> {
    const [files, submissions] = await Promise.all([
      this._repository.findOrganizationFiles(orgId),
      this._repository.findOrganizationSubmissions(orgId),
    ]);

    const fileIds = new Set(files.map((file) => file.id));
    const targets: StorageCleanupTarget[] = files
      .filter((file) => !!file.path)
      .map((file) => ({ path: file.path, folderId: file.folderId }));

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

    let removed = 0;
    const pending: Array<{
      dedupeKey: string;
      path: string;
      snapshot: StorageObjectSnapshot;
      error: unknown;
    }> = [];
    const seen = new Set<string>();

    for (const target of targets) {
      const snapshot = await this._snapshotForTarget(orgId, target);
      const dedupeKey = this._dedupeKey(snapshot, target.path);
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      try {
        await this._storage.removeObjectForSnapshot(snapshot, target.path);
        removed++;
      } catch (error) {
        if (isMissingObjectError(error)) {
          removed++;
          continue;
        }
        pending.push({ dedupeKey, path: target.path, snapshot, error });
      }
    }

    if (pending.length) {
      await this._repository.createTasks(
        pending.map((item) => ({
          organizationId: item.snapshot.organizationId,
          dedupeKey: item.dedupeKey,
          path: item.path,
          baseStorage: item.snapshot.baseStorage,
          providerType: item.snapshot.type,
          providerVersion: item.snapshot.version,
          credentials: item.snapshot.credentials,
          region: item.snapshot.region,
          bucket: item.snapshot.bucket,
          endpoint: item.snapshot.endpoint,
          publicUrl: item.snapshot.publicUrl,
          lastError: safeError(item.error),
        })),
      );
      this._logger.warn(
        `Organization ${orgId}: ${pending.length} storage object(s) could not be removed; cleanup queued`,
      );
    }

    return { removed, pending: pending.length };
  }

  /**
   * Retry durable cleanup rows. Missing objects count as success; transient
   * failures back off exponentially and remain queued for the next sweep.
   */
  async processPending(
    limit = BATCH_SIZE,
  ): Promise<{ removed: number; remaining: number }> {
    const tasks = (await this._repository.findPending(
      new Date(),
      limit,
    )) as PendingTask[];
    let removed = 0;

    for (const task of tasks) {
      try {
        await this._storage.removeObjectForSnapshot(
          snapshotOfTask(task),
          task.path,
        );
        await this._repository.deleteTask(task.id);
        removed++;
      } catch (error) {
        if (isMissingObjectError(error)) {
          await this._repository.deleteTask(task.id);
          removed++;
          continue;
        }
        const delay = Math.min(3600, 30 * 2 ** Math.min(task.attempts, 7));
        await this._repository.markFailed(
          task.id,
          safeError(error),
          new Date(Date.now() + delay * 1000),
        );
        this._logger.warn(
          `Storage cleanup ${task.id} (${task.path}) failed; retrying in ${delay}s: ${safeError(error)}`,
        );
      }
    }

    return { removed, remaining: tasks.length - removed };
  }

  private _snapshotForTarget(
    orgId: string,
    target: StorageCleanupTarget,
  ): Promise<StorageObjectSnapshot> {
    if (target.providerId) {
      return this._storage.snapshotForConfig(target.providerId, orgId);
    }
    if (target.base) {
      return Promise.resolve(this._storage.snapshotForBase(orgId));
    }
    return this._storage.snapshotForFolder(target.folderId, orgId);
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
