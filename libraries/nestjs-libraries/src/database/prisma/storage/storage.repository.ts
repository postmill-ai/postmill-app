import { Injectable } from '@nestjs/common';
import { Prisma, StorageProviderType } from '@prisma/client';
import { PrismaRepository } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getPlatformStorageConfig } from '@postmill-ai/helpers/storage/platform-storage';
import {
  bucketFlatKeyScope,
  canonicalizeStoredStorageObjectPath,
  generatedPosterUrlFromMetadata,
  originalTiffPathFromMetadata,
  storedFileStorageIdentityKeys,
  type StorageConfigIdentityMetadata,
  type StoredStorageIdentityOptions,
  type StoredStorageObjectIdentityOptions,
} from '../file/storage-object-path';

@Injectable()
export class StorageRepository {
  constructor(
    private _storage: PrismaRepository<'storageProviderConfig'>,
    private _folder: PrismaRepository<'fileFolder'>,
    private _file: PrismaRepository<'file'>,
    private _org: PrismaRepository<'organization'>
  ) {}

  findByOrg(orgId: string) {
    return this._storage.model.storageProviderConfig.findMany({
      where: { organizationId: orgId },
      orderBy: { createdAt: 'desc' },
    });
  }

  findByFingerprint(orgId: string, fingerprint: string) {
    return this._storage.model.storageProviderConfig.findFirst({
      where: { organizationId: orgId, accountFingerprint: fingerprint },
    });
  }

  findById(orgId: string, id: string) {
    return this._storage.model.storageProviderConfig.findUnique({
      where: { id, organizationId: orgId },
    });
  }

  /**
   * Concrete provider config ids across every organization that resolve to the
   * same bucket scope as `metadata`. Used to keep a conservative identity
   * guard scoped to rows that could actually alias a candidate object: shared
   * custom storage is addressable through distinct config ids in different
   * organizations, while two buckets on one endpoint origin stay disjoint.
   */
  async findIdsSharingBucketScope(
    metadata: StorageConfigIdentityMetadata,
  ): Promise<string[]> {
    const bucketScope = bucketFlatKeyScope(metadata);
    const bucket = metadata.bucket?.trim();
    if (!bucketScope || !bucket) return [];
    const configs = await this._storage.model.storageProviderConfig.findMany({
      where: { bucket },
      select: {
        id: true,
        type: true,
        bucket: true,
        endpoint: true,
        publicUrl: true,
        region: true,
      },
    });
    return configs
      .filter((config) => bucketFlatKeyScope(config) === bucketScope)
      .map((config) => config.id);
  }

  /**
   * Organizations that own a provider config resolving to the same bucket
   * scope as `metadata`. Their rows with NULL provenance (written before
   * File.storageProviderId existed, or by a pre-v2 replica) may still point
   * into the shared bucket, so the identity guard must treat them as possible
   * aliases until provenance is repaired.
   */
  async findOrganizationIdsSharingBucketScope(
    metadata: StorageConfigIdentityMetadata,
  ): Promise<string[]> {
    const bucketScope = bucketFlatKeyScope(metadata);
    const bucket = metadata.bucket?.trim();
    if (!bucketScope || !bucket) return [];
    const configs = await this._storage.model.storageProviderConfig.findMany({
      where: { bucket },
      select: {
        organizationId: true,
        type: true,
        bucket: true,
        endpoint: true,
        publicUrl: true,
        region: true,
      },
    });
    return [
      ...new Set(
        configs
          .filter((config) => bucketFlatKeyScope(config) === bucketScope)
          .map((config) => config.organizationId)
          .filter((id): id is string => typeof id === 'string' && !!id),
      ),
    ];
  }

  create(data: {
    organizationId: string;
    type: StorageProviderType;
    name: string;
    credentials?: string;
    region?: string;
    bucket?: string;
    endpoint?: string;
    publicUrl?: string;
    quotaBytes?: bigint;
    accountFingerprint?: string;
    version?: string;
  }) {
    return this._storage.model.storageProviderConfig.create({
      data: { ...data, version: data.version ?? 'v1' },
    });
  }

  update(
    orgId: string,
    id: string,
    data: {
      name?: string;
      credentials?: string;
      region?: string;
      bucket?: string;
      endpoint?: string;
      publicUrl?: string;
      quotaBytes?: bigint;
      mounted?: boolean;
    }
  ) {
    return this._storage.model.storageProviderConfig.update({
      where: { id, organizationId: orgId },
      data,
    });
  }

  delete(orgId: string, id: string) {
    return this._storage.model.storageProviderConfig.delete({
      where: { id, organizationId: orgId },
    });
  }

  findMountedByOrg(orgId: string) {
    return this._storage.model.storageProviderConfig.findMany({
      where: { organizationId: orgId, mounted: true },
      orderBy: { createdAt: 'asc' },
    });
  }

  countByOrg(orgId: string) {
    return this._storage.model.storageProviderConfig.count({
      where: { organizationId: orgId },
    });
  }

  // ── Org quota (#57) ──
  async getOrgQuota(orgId: string): Promise<bigint> {
    const org = await this._org.model.organization.findUnique({
      where: { id: orgId },
      select: { localStorageQuotaBytes: true },
    });
    if (org?.localStorageQuotaBytes) return org.localStorageQuotaBytes;

    const envGb = parseInt(process.env.LOCAL_STORAGE_QUOTA_GB || '5', 10);
    return BigInt(envGb) * BigInt(1024 * 1024 * 1024);
  }

  async setOrgQuota(orgId: string, quotaBytes: bigint): Promise<void> {
    await this._org.model.organization.update({
      where: { id: orgId },
      data: { localStorageQuotaBytes: quotaBytes },
    });
  }

  // ── Migration source-media resolution (#48/#50) ──
  // Source = files whose bytes live on that backend. File.storageProviderId is
  // the provenance recorded at write time; null means the platform base. Folder
  // ancestry is deliberately NOT used: a folder can be detached from its mount
  // without moving the bytes.
  #sourceMediaWhere(
    orgId: string,
    source: { id: string; type: StorageProviderType }
  ): Prisma.FileWhereInput {
    // A LOCAL source is the platform base when the deployment stores the
    // platform on local disk; new rows normalize to null, and `source.id` covers
    // rows written before that normalization. With an S3 platform base, LOCAL is
    // a distinct backend, so only its own id belongs to it. NULL needs its own
    // branch (OR), because Prisma rejects a null element in `in` and SQL `IN`
    // never matches NULL.
    const localPlatformBase =
      source.type === StorageProviderType.LOCAL &&
      getPlatformStorageConfig().provider !== 's3';

    // Trashed rows still hold bytes on the source backend and count toward
    // deleteConfig's countFilesByProvider, so migration must move them too
    // (KAN-2276). They keep their deletedAt state and remain restorable.
    if (localPlatformBase) {
      return {
        organizationId: orgId,
        OR: [
          { storageProviderId: null },
          { storageProviderId: source.id },
        ],
      };
    }

    return {
      organizationId: orgId,
      storageProviderId: source.id,
    };
  }

  async countSourceMedia(
    orgId: string,
    source: { id: string; type: StorageProviderType }
  ): Promise<{ count: number; totalBytes: bigint }> {
    const where = this.#sourceMediaWhere(orgId, source);
    const [count, agg] = await Promise.all([
      this._file.model.file.count({ where }),
      this._file.model.file.aggregate({ where, _sum: { fileSize: true } }),
    ]);
    return { count, totalBytes: BigInt(agg._sum.fileSize ?? 0) };
  }

  findSourceMediaPage(
    orgId: string,
    source: { id: string; type: StorageProviderType },
    cursor: string | undefined,
    limit: number
  ) {
    const where = this.#sourceMediaWhere(orgId, source);
    return this._file.model.file.findMany({
      // Page by id, not cursor+skip: migration rewrites each row so it no
      // longer matches the source filter, and Prisma's cursor anchor would
      // then skip the first remaining row of the next page (#KAN-1544).
      where: cursor ? { ...where, id: { gt: cursor } } : where,
      orderBy: { id: 'asc' },
      take: limit,
      select: {
        id: true,
        name: true,
        originalName: true,
        path: true,
        thumbnail: true,
        type: true,
        fileSize: true,
        metadata: true,
        storageProviderId: true,
      },
    });
  }

  findMediaLocation(orgId: string, id: string) {
    return this._file.model.file.findUnique({
      where: { id, organizationId: orgId },
      select: { path: true },
    });
  }

  async updateMediaLocation(
    orgId: string,
    id: string,
    path: string,
    folderId: string | null,
    storageProviderId: string | null,
    identityOptions?: StoredStorageIdentityOptions,
  ) {
    const existing =
      typeof this._file.model.file.findFirst === 'function'
        ? await this._file.model.file.findFirst({
            where: { id, organizationId: orgId },
            select: {
              path: true,
              thumbnail: true,
              metadata: true,
              storageProviderId: true,
              storageIdentityKeys: true,
            },
          })
        : null;
    let resolvedIdentityOptions = identityOptions;
    if (!resolvedIdentityOptions && existing) {
      const metadataByProvider = new Map<string, StorageConfigIdentityMetadata>();
      const inferProviderId = (
        candidate: string | null | undefined,
      ): string | null | undefined => {
        if (!candidate) return undefined;
        const canonical = canonicalizeStoredStorageObjectPath(candidate);
        const basename = canonical?.split('/').filter(Boolean).pop();
        if (!basename) return undefined;
        const suffix = `|${basename}`;
        for (const key of existing.storageIdentityKeys ?? []) {
          if (!key.startsWith('flat:provider:') || !key.endsWith(suffix)) {
            continue;
          }
          const encoded = key.slice('flat:provider:'.length, -suffix.length);
          try {
            return decodeURIComponent(encoded);
          } catch {
            return encoded;
          }
        }
        return undefined;
      };
      const poster = generatedPosterUrlFromMetadata(existing.metadata);
      const originalTiffPath = originalTiffPathFromMetadata(existing.metadata);
      const secondaryOwners = new Map<string, string | null>();
      for (const secondary of [existing.thumbnail, poster, originalTiffPath]) {
        if (!secondary || secondary === path) continue;
        secondaryOwners.set(
          secondary,
          inferProviderId(secondary) ?? existing.storageProviderId,
        );
      }
      const providerIds = new Set(
        [
          storageProviderId,
          existing.storageProviderId,
          ...secondaryOwners.values(),
        ].filter(
          (value): value is string => typeof value === 'string' && !!value,
        ),
      );
      const resolverAvailable = typeof this.findById === 'function';
      let unresolved = false;
      for (const providerId of providerIds) {
        if (!resolverAvailable) continue;
        const config = await this.findById(orgId, providerId);
        if (!config) {
          unresolved = true;
          continue;
        }
        metadataByProvider.set(providerId, {
          type: config.type,
          bucket: config.bucket,
          endpoint: config.endpoint,
          publicUrl: config.publicUrl,
          region: config.region,
        });
      }
      if (unresolved) {
        resolvedIdentityOptions = { unresolved: true };
      } else {
        const objectOptions = new Map<
          string,
          StoredStorageObjectIdentityOptions
        >();
        const makeOptions = (
          providerId: string | null | undefined,
        ): StoredStorageObjectIdentityOptions => ({
          storageProviderId: providerId ?? null,
          storageConfig:
            providerId && metadataByProvider.has(providerId)
              ? metadataByProvider.get(providerId) ?? null
              : null,
        });
        objectOptions.set(path, makeOptions(storageProviderId));
        for (const [secondary, ownerId] of secondaryOwners) {
          objectOptions.set(secondary, makeOptions(ownerId));
        }
        resolvedIdentityOptions = {
          ...makeOptions(storageProviderId),
          objectOptions,
        };
      }
    }
    const poster = existing
      ? generatedPosterUrlFromMetadata(existing.metadata)
      : null;
    const originalTiffPath = existing
      ? originalTiffPathFromMetadata(existing.metadata)
      : null;
    return this._file.model.file.update({
      where: { id, organizationId: orgId },
      data: {
        path,
        folderId,
        storageProviderId,
        ...(existing && resolvedIdentityOptions
          ? {
              storageIdentityKeys: storedFileStorageIdentityKeys(
                orgId,
                path,
                existing.thumbnail,
                poster,
                resolvedIdentityOptions,
                originalTiffPath
              ),
            }
          : {}),
      },
    });
  }

  countFilesByProvider(orgId: string, providerId: string) {
    return this._file.model.file.count({
      where: { organizationId: orgId, storageProviderId: providerId },
    });
  }

  // ── Mount-folder lifecycle (#55) ──
  findMountFolder(orgId: string, providerId: string) {
    return this._folder.model.fileFolder.findFirst({
      where: { organizationId: orgId, storageProviderId: providerId },
    });
  }

  createMountFolder(orgId: string, providerId: string, name: string) {
    return this._folder.model.fileFolder.create({
      data: { organizationId: orgId, name, storageProviderId: providerId },
    });
  }

  /**
   * Drop only the empty mount roots. Non-empty roots keep their provider link:
   * nulling it would make every file inside resolve to platform storage while
   * its bytes stayed on the unmounted backend. Files retain their own
   * `storageProviderId`, so keeping the folder attached is what preserves
   * reads/moves/deletes through the real backend.
   */
  async removeEmptyMountFolders(orgId: string, providerId: string) {
    const folders = await this._folder.model.fileFolder.findMany({
      where: { organizationId: orgId, storageProviderId: providerId },
      include: { _count: { select: { files: true, children: true } } },
    });
    const emptyIds = folders
      .filter((f) => f._count.files === 0 && f._count.children === 0)
      .map((f) => f.id);

    if (emptyIds.length) {
      await this._folder.model.fileFolder.deleteMany({
        where: { id: { in: emptyIds }, organizationId: orgId },
      });
    }
  }

  async getStorageUsedByOrg(orgId: string): Promise<bigint> {
    const result = await this._file.model.file.aggregate({
      where: { organizationId: orgId },
      _sum: { fileSize: true },
    });
    return BigInt(result._sum?.fileSize ?? 0);
  }

  async getUsageByFolder(
    orgId: string
  ): Promise<Array<{ folderId: string; folderName: string; totalBytes: bigint }>> {
    const result = await this._file.model.file.groupBy({
      by: ['folderId'],
      where: { organizationId: orgId },
      _sum: { fileSize: true },
    });

    const folderIds = result.map((row) => row.folderId).filter(Boolean) as string[];
    const nameById = new Map<string, string>();
    if (folderIds.length > 0) {
      const folders = await this._folder.model.fileFolder.findMany({
        where: { id: { in: folderIds } },
        select: { id: true, name: true },
      });
      for (const folder of folders) {
        nameById.set(folder.id, folder.name);
      }
    }

    const withNames = result.map((row) => ({
      folderId: row.folderId || 'unfoldered',
      folderName: row.folderId ? nameById.get(row.folderId) || 'Unknown' : 'Unfoldered',
      totalBytes: BigInt(row._sum?.fileSize ?? 0),
    }));

    return withNames.sort((a, b) => (b.totalBytes > a.totalBytes ? 1 : -1));
  }

  async getUsageByProvider(
    orgId: string
  ): Promise<Array<{ providerId: string; providerName: string; totalBytes: bigint }>> {
    const result = await this._file.model.file.groupBy({
      by: ['folderId'],
      where: { organizationId: orgId },
      _sum: { fileSize: true },
    });

    const folderIds = result.map((row) => row.folderId).filter(Boolean) as string[];
    const providerByFolderId = new Map<string, string | null>();
    if (folderIds.length > 0) {
      const folders = await this._folder.model.fileFolder.findMany({
        where: { id: { in: folderIds } },
        select: { id: true, storageProviderId: true },
      });
      for (const folder of folders) {
        providerByFolderId.set(folder.id, folder.storageProviderId);
      }
    }

    const byProvider = new Map<string, bigint>();
    for (const row of result) {
      const providerId = row.folderId
        ? providerByFolderId.get(row.folderId) || 'local'
        : 'local';
      const currentBytes = byProvider.get(providerId) || BigInt(0);
      byProvider.set(providerId, currentBytes + BigInt(row._sum?.fileSize ?? 0));
    }

    const providers = await this._storage.model.storageProviderConfig.findMany({
      where: { organizationId: orgId },
    });

    return Array.from(byProvider.entries())
      .map(([providerId, totalBytes]) => {
        const provider = providers.find((p) => p.id === providerId);
        return {
          providerId,
          providerName: provider?.name || 'Unknown',
          totalBytes,
        };
      })
      .sort((a, b) => (b.totalBytes > a.totalBytes ? 1 : -1));
  }

  async updateHealthCheck(
    orgId: string,
    id: string,
    success: boolean,
    error?: string
  ): Promise<void> {
    await this._storage.model.storageProviderConfig.update({
      where: { id, organizationId: orgId },
      data: success
        ? { lastHealthCheck: new Date(), lastHealthError: null }
        : { lastHealthError: error },
    });
  }

  setDefaultFolder(providerId: string, folderId: string | null, orgId: string) {
    return this._storage.model.storageProviderConfig.update({
      where: { id: providerId, organizationId: orgId },
      data: { defaultFolderId: folderId },
    });
  }

  getProviderForFolder(folderId: string, orgId: string) {
    return this._folder.model.fileFolder.findFirst({
      where: { id: folderId, organizationId: orgId },
      select: { storageProviderId: true },
    });
  }

  // Ancestor-aware folder lookup: walks parentId chain to find the mount-root
  // folder carrying storageProviderId. Returns minimal shape for the walk.
  findFolderWithProvider(id: string, orgId: string) {
    return this._folder.model.fileFolder.findFirst({
      where: { id, organizationId: orgId },
      select: { id: true, parentId: true, storageProviderId: true, organizationId: true },
    });
  }

  // Direct folder lookup scoped to an org.
  findFolder(id: string, orgId: string) {
    return this._folder.model.fileFolder.findFirst({
      where: { id, organizationId: orgId },
    });
  }
}
