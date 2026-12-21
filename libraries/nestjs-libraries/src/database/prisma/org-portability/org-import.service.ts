import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { User } from '@prisma/client';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import {
  appendFileSync,
  chmodSync,
  createReadStream,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import path from 'path';
import { tmpdir } from 'os';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { EncryptionService } from '@postmill-ai/nestjs-libraries/encryption/encryption.service';
import { AuditService } from '@postmill-ai/nestjs-libraries/database/prisma/audit/audit.service';
import { NotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service';
import { OrganizationService } from '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.service';
import {
  assertCustomRoleKey,
  RolesService,
} from '@postmill-ai/nestjs-libraries/database/prisma/roles/roles.service';
import { DesignerDocService } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.service';
import { assertSupportedDesignerDocVersion } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.version';
import { rewriteDocFileRefs, type FileRefRemap } from '@postmill-ai/nestjs-libraries/media/designer-doc/doc-file-refs';
import { inngest, isInngestEnabled } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import { OrgPortabilityRepository } from './org-portability.repository';
import { OrgImportRepository, type OrgImportTransaction } from './org-import.repository';
import {
  extractOrgArchive,
  readOrgArchiveManifest,
  readOrgDomainRows,
  validateOrgArchiveWithKey,
  type OrgArchiveExtraction,
} from './org-import-archive';
import { ensureOrgSpoolDir } from './org-portability.archive';
import {
  decryptOrgSecretRefs,
  unwrapOrgArchiveKey,
  verifyOrgManifestMac,
} from './org-portability.crypto';
import {
  ORG_EXPORT_SCHEMA,
  ORG_PORTABILITY_IMPORT_EVENT,
  ORG_PORTABILITY_REGENERATED_TOKEN_FIELDS,
  ORG_PORTABILITY_SECRET_FIELDS,
  orgPortabilityMaxArchiveBytes,
  type OrgPortabilityManifest,
} from './org-portability.types';
import {
  lowerFirst,
  orgPortabilityImportOrder,
  orgPortabilityModelNames,
} from './org-portability.domains';

import {
  generatedPosterUrlFromMetadata,
  originalTiffPathFromMetadata,
  storageProviderTypeUsesFlatKey,
  storedFileStorageIdentityKeys,
  unresolvedStorageIdentityKey,
  type StorageConfigIdentityMetadata,
  type StoredStorageIdentityOptions,
  type StoredStorageObjectIdentityOptions,
} from '@postmill-ai/nestjs-libraries/database/prisma/file/storage-object-path';

const CHUNK_BYTES = 8 * 1024 * 1024;
const INSERT_BATCH_SIZE = 500;
const FILE_ID_KEYS = new Set(['fileId', 'originalFileId', 'maskFileId', 'introFileId', 'outroFileId']);
const USER_FIELDS = new Set(['userId', 'createdById', 'ownerId', 'approvedById', 'assignedToId', 'resolvedById', 'targetUserId']);
const PROVIDER_CONFIGS = new Set([
  'StorageProviderConfig',
  'OrgProviderConfiguration',
  'AIOrgProviderConfig',
  'MediaProviderConfig',
  'OrgShortLinkConfig',
  'OrgVpnConfig',
  'CommsProviderConfig',
  'ContentPackConfig',
]);
const ENUM_VALUES = new Map<string, Set<string>>(
  Prisma.dmmf.datamodel.enums.map((enumeration) => [
    enumeration.name,
    new Set(enumeration.values.map((value) => value.name)),
  ]),
);
const sha256File = async (filePath: string): Promise<string> => {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
};
const safeError = (error: unknown): string =>
  ((error as Error)?.message || 'Organization import failed')
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(/data:\S+/gi, '[data]')
    .replace(/v2:\S+/gi, '[encrypted]')
    .replace(/\s+/g, ' ')
    .slice(0, 300);

/**
 * File and font bytes an import will write into destination storage. Missing
 * assets contribute nothing; duplicate content is counted per archive entry so
 * duplicate File rows consume quota the same way they do in the storage meter.
 */
export const orgArchiveAssetBytes = (
  manifest: Pick<OrgPortabilityManifest, 'assets'>,
): number =>
  Object.values(manifest.assets).reduce((total, asset) => {
    if (asset.missing) return total;
    const size = Number(asset.size);
    return total + (Number.isSafeInteger(size) && size > 0 ? size : 0);
  }, 0);

/** Human-readable byte count for the import-specific quota message. */
const formatStorageBytes = (bytes: number): string => {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 || value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
};

const stripAssetUrlQuery = (value: string): string => {
  if (!/^https?:\/\//i.test(value)) return value;
  try {
    const url = new URL(value);
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return value.split('?')[0].split('#')[0];
  }
};

/**
 * Decode an import chunk and reject malformed payloads with a 400. The DTO
 * enforces the same contract, but `Buffer.from(..., 'base64')` silently drops
 * invalid characters, so validate at the point of use too. The expected byte
 * length is derived from the canonical base64 encoding rather than re-encoding
 * the buffer, so non-canonical trailing bits stay accepted.
 */
const decodeBase64Chunk = (data: string): Buffer => {
  if (data.length % 4 !== 0) {
    throw new BadRequestException('Invalid import chunk.');
  }
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length !== (data.length / 4) * 3 - padding) {
    throw new BadRequestException('Invalid import chunk.');
  }
  return bytes;
};

interface AssetStage {
  sha256: string;
  path: string;
  mime: string;
  size: string;
}

interface MemberInvite {
  email: string;
  roleId: string;
}

interface SkippedInvite {
  email: string;
  roleId: string;
  reason: string;
}

interface InvitationReport {
  sent: number;
  skipped: SkippedInvite[];
}

interface ImportMaps {
  organizationId: string;
  defaultLocalProviderId: string | null;
  ids: Record<string, Map<string, string | null>>;
  roles: Map<string, string>;
  systemRoles: Map<string, string>;
  permissions: Map<string, string>;
  users: Map<string, string>;
  files: Map<string, FileRefRemap>;
  paths: Map<string, string | null>;
  strictFontMapping: boolean;
  videoFileIds: string[];
  /** Destination organization owner — fallback identity for imported user references. */
  ownerId: string;
  ownerEmail: string;
}

const ORGANIZATION_PROFILE_FIELDS = [
  'addressLine1',
  'addressLine2',
  'city',
  'region',
  'postalCode',
  'country',
  'phone',
  'primaryContactName',
  'primaryContactEmail',
] as const;

@Injectable()
export class OrgImportService {
  private readonly _logger = new Logger(OrgImportService.name);

  constructor(
    private readonly _portability: OrgPortabilityRepository,
    private readonly _repository: OrgImportRepository,
    private readonly _storage: StorageService,
    private readonly _encryption: EncryptionService,
    private readonly _designerDoc: DesignerDocService,
    private readonly _organizations: OrganizationService,
    private readonly _roles: RolesService,
    private readonly _audit: AuditService,
    private readonly _notifications: NotificationService,
  ) {}

  private _publicJob(job: any) {
    if (!job) return null;
    const { keyWrap: _keyWrap, stagedAssets: _stagedAssets, ...progress } = job.progress || {};
    return {
      id: job.id,
      kind: job.kind,
      status: job.status,
      progress,
      archiveSha256: job.archiveSha256,
      expiresAt: job.expiresAt,
      error: job.error,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
    };
  }

  private _spoolRoot(): string {
    return path.resolve(process.env.ORG_PORTABILITY_SPOOL_DIR || path.join(tmpdir(), 'postmill-org-archives'));
  }

  private async _assertOwner(orgId: string, ownerId: string): Promise<void> {
    if (!(await this._portability.isOwnerOrAdmin(orgId, ownerId))) {
      throw new BadRequestException('Only an organization owner or admin can import an organization.');
    }
  }

  private async _assertDestination(orgId: string) {
    const destination = await this._repository.destination(orgId);
    if (!destination.organization || destination.organization.setupCompletedAt) {
      throw new BadRequestException('Import is available only while organization setup is incomplete.');
    }
    if (destination.nonEmptyDomains.length) {
      throw new BadRequestException('Import requires an empty destination organization.');
    }
    return destination;
  }

  private async _assertDestinationAtCommit(
    tx: OrgImportTransaction,
    orgId: string,
    importerId: string,
    expectedUpdatedAt: Date,
  ): Promise<void> {
    const destination = await this._repository.lockDestination(tx, orgId);
    if (!(await this._repository.lockImporterMembership(tx, orgId, importerId))) {
      throw new BadRequestException('Only an organization owner or admin can import an organization.');
    }
    if (!destination.organization || destination.organization.setupCompletedAt) {
      throw new BadRequestException('Import is available only while organization setup is incomplete.');
    }
    if (destination.organization.updatedAt.getTime() !== expectedUpdatedAt.getTime()) {
      throw new BadRequestException('The destination organization changed while the import was staging. Retry the import.');
    }
    if (destination.nonEmptyDomains.length) {
      throw new BadRequestException('Import requires an empty destination organization.');
    }
  }

  private async _ownedJob(orgId: string, ownerId: string, jobId: string) {
    const job = await this._portability.getOwnedJob(orgId, ownerId, jobId);
    if (!job || job.kind !== 'import') throw new NotFoundException('Organization import not found.');
    return job;
  }

  async createUpload(orgId: string, ownerId: string) {
    await this._assertOwner(orgId, ownerId);
    await this._assertDestination(orgId);
    const root = this._spoolRoot();
    ensureOrgSpoolDir(root);
    const id = randomUUID();
    const spoolPath = path.join(root, `${id}.zip`);
    writeFileSync(spoolPath, new Uint8Array(), { flag: 'wx', mode: 0o600 });
    const job = await this._repository.createUploadJob(orgId, ownerId, spoolPath);
    await this._audit.record({
      orgId,
      userId: ownerId,
      action: 'org.import.upload-started',
      resource: 'OrgPortabilityJob',
      resourceId: job.id,
    });
    return this._publicJob(job);
  }

  private async _withUploadLock<T>(jobId: string, work: () => Promise<T>): Promise<T> {
    const key = `org-portability:upload:${jobId}`;
    const token = randomUUID();
    const acquired = await ioRedis.set(key, token, 'PX', 30_000, 'NX');
    if (acquired !== 'OK') throw new BadRequestException('Another import chunk is being uploaded. Retry this chunk.');
    try {
      return await work();
    } finally {
      await ioRedis.eval(
        `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`,
        1,
        key,
        token,
      );
    }
  }

  async appendChunk(orgId: string, ownerId: string, jobId: string, offset: number, data: string) {
    await this._assertOwner(orgId, ownerId);
    const job = await this._ownedJob(orgId, ownerId, jobId);
    if (job.status !== 'uploading' || !job.spoolPath) {
      throw new NotFoundException('Organization import upload not found.');
    }
    const bytes = decodeBase64Chunk(data);
    if (bytes.length > CHUNK_BYTES || !Number.isSafeInteger(offset) || offset < 0) {
      throw new BadRequestException('Invalid import chunk.');
    }
    return this._withUploadLock(jobId, async () => {
      if (statSync(job.spoolPath).size !== offset) {
        throw new BadRequestException('Import chunk offset does not match the uploaded bytes.');
      }
      if (BigInt(offset) + BigInt(bytes.length) > orgPortabilityMaxArchiveBytes()) {
        throw new BadRequestException('Archive exceeds the import size limit.');
      }
      appendFileSync(job.spoolPath, bytes, { mode: 0o600 });
      chmodSync(job.spoolPath, 0o600);
      const uploadedBytes = offset + bytes.length;
      await this._repository.updateProgress(jobId, { uploadedBytes });
      return { uploadedBytes };
    });
  }

  async getJob(orgId: string, ownerId: string, jobId: string) {
    await this._assertOwner(orgId, ownerId);
    return this._publicJob(await this._ownedJob(orgId, ownerId, jobId));
  }

  async validateUpload(orgId: string, ownerId: string, jobId: string, passphrase: string) {
    await this._assertOwner(orgId, ownerId);
    await this._assertDestination(orgId);
    if (!isInngestEnabled()) {
      throw new ServiceUnavailableException('Organization import requires Inngest background processing.');
    }
    const job = await this._ownedJob(orgId, ownerId, jobId);
    if (['validating', 'ready', 'pending', 'processing', 'completed'].includes(job.status)) {
      return this._publicJob(job);
    }
    if (job.status !== 'uploading' || !job.spoolPath) {
      throw new NotFoundException('Organization import upload not found.');
    }
    const manifest = readOrgArchiveManifest(job.spoolPath);
    let archiveKey: Buffer | undefined;
    try {
      archiveKey = unwrapOrgArchiveKey(manifest.crypto, passphrase);
    } catch {
      throw new BadRequestException('Archive passphrase is incorrect or the archive is damaged.');
    }
    try {
      const keyWrap = { kdf: manifest.crypto.kdf, wrappedKey: manifest.crypto.wrappedKey };
      const claimed = await this._repository.startValidation(
        jobId,
        this._encryption.encrypt(archiveKey.toString('base64')),
        {
          ...(job.progress as any),
          keyWrap,
          uploadedBytes: statSync(job.spoolPath).size,
        },
      );
      if (claimed.count !== 1) return this._publicJob(await this._repository.getJob(jobId));
    } finally {
      archiveKey?.fill(0);
    }
    try {
      await inngest.send({
        name: ORG_PORTABILITY_IMPORT_EVENT,
        data: { jobId, organizationId: orgId },
        id: `org-portability-validation-${jobId}-${randomUUID()}`,
      });
    } catch (error) {
      await this._repository.resetValidationJob(jobId);
      throw error;
    }
    await this._audit.record({
      orgId,
      userId: ownerId,
      action: 'org.import.validation-requested',
      resource: 'OrgPortabilityJob',
      resourceId: jobId,
    });
    return this._publicJob(await this._repository.getJob(jobId));
  }

  async commitImport(orgId: string, ownerId: string, jobId: string, passphrase: string) {
    await this._assertOwner(orgId, ownerId);
    if (!isInngestEnabled()) {
      throw new ServiceUnavailableException('Organization import requires Inngest background processing.');
    }
    const job = await this._ownedJob(orgId, ownerId, jobId);
    if (['pending', 'processing', 'completed'].includes(job.status)) return this._publicJob(job);
    await this._assertDestination(orgId);
    if (job.status !== 'ready' || !job.spoolPath || !job.archiveSha256 || !job.archiveKeyCiphertext) {
      throw new BadRequestException('Wait for background archive validation before starting import.');
    }
    const keyWrap = (job.progress as any)?.keyWrap;
    if (!keyWrap) throw new BadRequestException('Archive key metadata is missing. Validate the upload again.');
    let suppliedKey: Buffer | undefined;
    let storedKey: Buffer | undefined;
    try {
      suppliedKey = unwrapOrgArchiveKey(keyWrap, passphrase);
      storedKey = Buffer.from(this._encryption.decrypt(job.archiveKeyCiphertext), 'base64');
      if (suppliedKey.length !== storedKey.length || !timingSafeEqual(suppliedKey, storedKey)) {
        throw new BadRequestException('Archive passphrase is incorrect.');
      }
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      throw new BadRequestException('Archive passphrase is incorrect.');
    } finally {
      suppliedKey?.fill(0);
      storedKey?.fill(0);
    }
    // Reject before the job is queued so the setup UI gets an immediate 402 and
    // nothing is staged. `processImport` checks again before writing assets in
    // case usage changed between this request and the background run.
    await this._assertArchiveWithinQuota(orgId, readOrgArchiveManifest(job.spoolPath));
    const claimed = await this._repository.prepareCommit(jobId, job.progress || {});
    if (claimed.count !== 1) return this._publicJob(await this._repository.getJob(jobId));
    try {
      await inngest.send({
        name: ORG_PORTABILITY_IMPORT_EVENT,
        data: { jobId, organizationId: orgId },
        id: `org-portability-import-${jobId}`,
      });
    } catch (error) {
      await this._repository.resetPendingJob(jobId);
      throw error;
    }
    await this._audit.record({
      orgId,
      userId: ownerId,
      action: 'org.import.requested',
      resource: 'OrgPortabilityJob',
      resourceId: jobId,
    });
    return this._publicJob(await this._repository.getJob(jobId));
  }

  async processImport(jobId: string): Promise<void> {
    const validating = await this._repository.claimValidationJob(jobId);
    if (validating.count) {
      await this._processValidation(jobId);
      return;
    }
    let claimed = await this._repository.claimPendingJob(jobId);
    if (!claimed.count) claimed = await this._repository.claimProcessingJob(jobId);
    if (!claimed.count) return;
    const job = await this._repository.getJob(jobId);
    if (!job?.archiveKeyCiphertext || !job.spoolPath || !job.archiveSha256) return;

    let archiveKey: Buffer | undefined;
    let extraction: OrgArchiveExtraction | undefined;
    const stagedPaths: string[] = [];
    let committed = false;
    try {
      if ((await sha256File(job.spoolPath)) !== job.archiveSha256) {
        throw new BadRequestException('Archive checksum changed before background import.');
      }
      const destination = await this._assertDestination(job.organizationId);
      await this._cleanupStagedPaths(job.organizationId, (job.progress as any)?.stagedAssets || []);
      archiveKey = Buffer.from(this._encryption.decrypt(job.archiveKeyCiphertext), 'base64');
      extraction = await extractOrgArchive(job.spoolPath, path.dirname(job.spoolPath));
      if (!verifyOrgManifestMac(extraction.manifest, archiveKey)) {
        throw new BadRequestException('Archive integrity verification failed.');
      }
      const secretRefs = decryptOrgSecretRefs(extraction.manifest.crypto.secrets, archiveKey);
      archiveKey.fill(0);
      archiveKey = undefined;
      const stages = await this._stageAssets(jobId, extraction, job.organizationId, stagedPaths, job.progress || {});
      const secrets = new Map(secretRefs.map((secret) => [`${secret.model}:${secret.id}:${secret.field}`, secret.value]));
      const incomingBytes = orgArchiveAssetBytes(extraction.manifest);
      const result = await this._repository.transaction(async (tx) => {
        // Take the quota lock before the destination row/FK locks so it matches
        // the upload lock order (quota lock -> row/FK locks) and cannot
        // deadlock with a concurrent upload. The authoritative check runs again
        // immediately before the File rows are inserted below.
        if (incomingBytes > 0) {
          await this._storage.lockHostedStorageQuotaInTransaction(tx, job.organizationId);
        }
        await this._assertDestinationAtCommit(
          tx,
          job.organizationId,
          job.ownerId,
          destination.organization!.updatedAt,
        );
        const maps = await this._initialMaps(tx, job.organizationId, extraction!, stages);
        const importer = await this._repository.userById(tx, job.ownerId);
        if (!importer) throw new BadRequestException('Importing user not found.');
        await this._updateOrganization(tx, job.organizationId, extraction!);
        await this._importCustomRoles(tx, extraction!, maps, importer as User);
        const invites = await this._mapMembers(extraction!, maps);
        const collapsedRows: Record<string, number> = {};
        const skippedRows: Record<string, number> = {};
        for (const model of orgPortabilityImportOrder()) {
          if (model === 'File') {
            await this._assertArchiveWithinQuota(job.organizationId, extraction!.manifest, tx);
          }
          const report = await this._importModel(tx, model, extraction!, maps, secrets);
          if (report.collapsed) collapsedRows[model] = report.collapsed;
          if (report.skipped) skippedRows[model] = report.skipped;
        }
        await this._importRelations(tx, extraction!, maps);
        await this._repository.updateOrganization(tx, job.organizationId, { setupCompletedAt: new Date() });
        const completed = await this._repository.completeJobInTransaction(tx, jobId, {
          counts: (job.progress as any)?.counts || {},
          source: extraction!.manifest.source,
          createdAt: extraction!.manifest.createdAt,
          missingAssets: extraction!.manifest.counts.missingAssets || 0,
          collapsedRows,
          skippedRows,
          completedAt: new Date().toISOString(),
        });
        if (completed.count !== 1) {
          throw new Error('Organization import claim was lost before commit (job expired or failed).');
        }
        return {
          invites,
          videoFileIds: maps.videoFileIds,
          collapsedRows,
          skippedRows,
        };
      });
      committed = true;
      rmSync(job.spoolPath, { force: true });
      await this._audit.record({
        orgId: job.organizationId,
        userId: job.ownerId,
        action: 'org.import.completed',
        resource: 'OrgPortabilityJob',
        resourceId: jobId,
        metadata: {
          counts: (job.progress as any)?.counts || {},
          collapsedRows: result.collapsedRows,
          skippedRows: result.skippedRows,
        },
      }).catch((error) => this._logger.warn(`Import audit failed for ${jobId}: ${safeError(error)}`));
      // Completion polling lives in the setup step, which the user may have left
      // while the background job was still running. Leave a durable in-app notice
      // for the initiator so the finished import is never silent.
      await this._notifyImportOutcome(jobId, job.organizationId, job.ownerId, 'completed');
      // Invitations are issued as the importing user, so an admin-run import cannot
      // grant a role beyond the admin's own assignment ceiling. The destination
      // owner remains the authorship fallback above, not the invitation actor.
      const invitations = await this._sendInvitations(job.organizationId, job.ownerId, result.invites);
      if (result.invites.length) {
        const completedJob = await this._repository.getJob(jobId);
        if (completedJob) {
          await this._repository.updateProgress(jobId, {
            ...((completedJob.progress as any) || {}),
            invitations,
          }).catch((error) => this._logger.warn(`Import invitation report failed for ${jobId}: ${safeError(error)}`));
        }
        if (invitations.skipped.length) {
          await this._audit.record({
            orgId: job.organizationId,
            userId: job.ownerId,
            action: 'org.import.invitations-skipped',
            resource: 'OrgPortabilityJob',
            resourceId: jobId,
            metadata: { sent: invitations.sent, skipped: invitations.skipped },
          }).catch((error) => this._logger.warn(`Import invitation audit failed for ${jobId}: ${safeError(error)}`));
        }
      }
      await this._regenerateThumbnails(jobId, job.organizationId, result.videoFileIds);
    } catch (error) {
      if (!committed) {
        await this._cleanupStagedPaths(job.organizationId, stagedPaths);
        rmSync(job.spoolPath, { force: true });
        const message = safeError(error);
        this._logger.warn(`Organization import ${jobId} failed: ${message}`);
        await this._repository.failJob(jobId, message, { archiveSha256: job.archiveSha256 });
        await this._notifyImportOutcome(jobId, job.organizationId, job.ownerId, 'failed', message);
      } else {
        this._logger.warn(`Organization import ${jobId} completed with a follow-up error: ${safeError(error)}`);
      }
    } finally {
      archiveKey?.fill(0);
      if (extraction) rmSync(extraction.directory, { recursive: true, force: true });
    }
  }

  /**
   * Record the background import outcome for the member who started it. The
   * setup step unmounts when the dialog/wizard is closed, so polling alone can
   * miss a job that finishes later. Failures here must never change the job
   * outcome.
   */
  private async _notifyImportOutcome(
    jobId: string,
    orgId: string,
    initiatorId: string,
    outcome: 'completed' | 'failed',
    error?: string,
  ): Promise<void> {
    try {
      await this._notifications.notify({
        orgId,
        category: 'announcements',
        title: outcome === 'completed' ? 'Organization import finished' : 'Organization import failed',
        message: outcome === 'completed'
          ? 'Your organization import finished and setup is complete. Open the dashboard to review the imported workspace.'
          : `Your organization import could not be completed: ${error || 'Unknown error'}. Retry the import from setup.`,
        link: outcome === 'completed' ? '/dashboard' : '/setup',
        metadata: { orgImportJobId: jobId, outcome },
        // Only the initiator started the import; do not fan this out to the whole org.
        targetUserIds: [initiatorId],
        inAppTargetUserId: initiatorId,
        channels: { email: false, push: false, inApp: true },
      });
    } catch (notificationError) {
      this._logger.warn(
        `Organization import ${jobId}: ${outcome} notification failed: ${safeError(notificationError)}`,
      );
    }
  }

  private async _processValidation(jobId: string): Promise<void> {
    const job = await this._repository.getJob(jobId);
    if (!job?.archiveKeyCiphertext || !job.spoolPath) return;
    let archiveKey: Buffer | undefined;
    try {
      const archiveSha256 = await sha256File(job.spoolPath);
      archiveKey = Buffer.from(this._encryption.decrypt(job.archiveKeyCiphertext), 'base64');
      const validation = await validateOrgArchiveWithKey(job.spoolPath, archiveKey);
      await this._repository.completeValidation(jobId, archiveSha256, {
        keyWrap: (job.progress as any)?.keyWrap,
        counts: validation.domainCounts,
        source: validation.manifest.source,
        createdAt: validation.manifest.createdAt,
        missingAssets: validation.manifest.counts.missingAssets || 0,
      });
    } catch (error) {
      const message = safeError(error);
      this._logger.warn(`Organization import validation ${jobId} failed: ${message}`);
      if (error instanceof BadRequestException || (error as any)?.code === 'ENOENT') {
        rmSync(job.spoolPath, { force: true });
        await this._repository.failJob(jobId, message, { archiveSha256: job.archiveSha256 });
      } else {
        const { keyWrap: _keyWrap, ...progress } = (job.progress || {}) as any;
        await this._repository.retryValidationJob(jobId, message, progress);
      }
    } finally {
      archiveKey?.fill(0);
    }
  }

  private async _cleanupStagedPaths(orgId: string, stagedPaths: string[]): Promise<void> {
    try {
      const adapter = await this._storage.getLocalAdapterForOrg(orgId, false);
      for (const stagedPath of new Set(stagedPaths)) {
        try {
          await adapter.removeFile(stagedPath);
        } catch {
          // Preserve the original import failure.
        }
      }
    } catch {
      // Storage setup can be the original failure; job cleanup still runs.
    }
  }

  /**
   * Enforce the hosted storage cap before asset bytes are written and again
   * under the quota lock inside the row-insert transaction (when `tx` is
   * supplied). The pre-staging call is only a fail-fast preflight: staging and
   * network writes happen outside a DB transaction, so the commit-time check is
   * the authoritative one and holds the same per-org lock until the File rows
   * commit. Self-host / unmetered deployments return immediately inside the
   * storage service, so billing-off installations are unaffected.
   *
   * The storage service's generic 402 ("Hosted storage limit reached") is
   * replaced with an import-specific message so the setup screen can explain
   * that the archive itself is too large for the current limit.
   */
  private async _assertArchiveWithinQuota(
    orgId: string,
    manifest: OrgPortabilityManifest,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const incomingBytes = orgArchiveAssetBytes(manifest);
    if (incomingBytes <= 0) return;
    try {
      if (tx) {
        await this._storage.assertHostedStorageQuotaInTransaction(tx, orgId, incomingBytes);
      } else {
        await this._storage.withHostedStorageQuota(orgId, incomingBytes, async () => undefined);
      }
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() === 402) {
        throw new HttpException(
          `This organization import needs ${formatStorageBytes(incomingBytes)} of storage, which exceeds the hosted storage limit. Buy a storage add-on or upgrade your plan, then start the import again.`,
          402,
        );
      }
      throw error;
    }
  }

  private async _stageAssets(
    jobId: string,
    extraction: OrgArchiveExtraction,
    orgId: string,
    stagedPaths: string[],
    progress: Prisma.JsonValue,
  ): Promise<Record<string, AssetStage>> {
    await this._assertArchiveWithinQuota(orgId, extraction.manifest);
    const adapter = await this._storage.getLocalAdapterForOrg(orgId, false);
    const stages: Record<string, AssetStage> = {};
    const byHash = new Map<string, AssetStage>();
    const fileIds = new Set((await readOrgDomainRows(extraction, 'File')).map((row) => row.id));
    for (const asset of Object.values(extraction.manifest.assets)) {
      if (asset.missing) continue;
      // Fonts are stored as brand-profile paths rather than File rows. Every other asset must
      // have a matching File row in this archive, or staging it would leave an orphan storage
      // object that no imported row can meter or delete.
      if (asset.kind !== 'font' && !fileIds.has(asset.fileId)) continue;
      const existing = byHash.get(asset.sha256);
      if (existing) {
        stages[asset.fileId] = existing;
        continue;
      }
      const source = extraction.assetPaths[asset.sha256];
      if (!source || BigInt(statSync(source).size) !== BigInt(asset.size)) {
        throw new BadRequestException('Archive asset is missing.');
      }
      const uploadedPath = await adapter.writeFileStream(source, asset.mime);
      const stage = { sha256: asset.sha256, path: uploadedPath, mime: asset.mime, size: asset.size };
      stagedPaths.push(uploadedPath);
      await this._repository.updateProgress(jobId, {
        ...(progress as any),
        stagedAssets: [...stagedPaths],
      });
      byHash.set(asset.sha256, stage);
      stages[asset.fileId] = stage;
    }
    return stages;
  }

  private async _initialMaps(
    tx: OrgImportTransaction,
    orgId: string,
    extraction: OrgArchiveExtraction,
    assets: Record<string, AssetStage>,
  ): Promise<ImportMaps> {
    const [systemRoles, permissions, owner, localProvider] = await Promise.all([
      this._repository.systemRoles(tx),
      this._repository.permissions(tx),
      this._repository.organizationOwner(tx, orgId),
      this._repository.defaultLocalProvider(tx, orgId),
    ]);
    if (!owner?.user?.email) {
      throw new BadRequestException('Destination organization owner not found.');
    }
    const maps: ImportMaps = {
      organizationId: orgId,
      defaultLocalProviderId: localProvider?.id || null,
      ids: Object.fromEntries([...orgPortabilityModelNames(), 'customRoles'].map((model) => [model, new Map<string, string | null>()])),
      roles: new Map(),
      systemRoles: new Map(systemRoles.map((role) => [role.key, role.id])),
      permissions: new Map(permissions.map((permission) => [`${permission.resource}:${permission.action}`, permission.id])),
      users: new Map(),
      files: new Map(),
      paths: new Map(),
      strictFontMapping: extraction.manifest.schema === ORG_EXPORT_SCHEMA,
      videoFileIds: [],
      ownerId: owner.userId,
      ownerEmail: owner.user.email.toLowerCase(),
    };
    for (const source of await readOrgDomainRows(extraction, 'customRoles')) {
      const id = randomUUID();
      maps.ids.customRoles.set(source.id, id);
      maps.roles.set(source.id, id);
    }
    for (const model of orgPortabilityModelNames()) {
      for (const source of await readOrgDomainRows(extraction, model)) {
        if (!source.id) throw new BadRequestException(`Archive ${model} row has no id.`);
        if (model === 'StorageProviderConfig' && source.type === 'LOCAL' && maps.defaultLocalProviderId) {
          maps.ids.StorageProviderConfig.set(source.id, maps.defaultLocalProviderId);
          continue;
        }
        if (model === 'File') {
          const asset = extraction.manifest.assets[source.id];
          // Archives written before the export-side File filter can contain rows that were
          // deliberately left out of the asset inventory (trash and Template Store submission
          // renders). Treat an absent manifest entry like an explicitly missing asset so those
          // rows are skipped instead of failing the whole import.
          if (!asset || asset.missing) {
            maps.ids.File.set(source.id, null);
            maps.paths.set(source.path, null);
            continue;
          }
          const stage = assets[source.id];
          if (!stage) throw new BadRequestException('Archive file bytes are missing.');
          const id = randomUUID();
          maps.ids.File.set(source.id, id);
          maps.files.set(source.id, { id, path: stage.path });
          maps.paths.set(source.path, stage.path);
          if (source.type === 'video' || stage.mime.startsWith('video/')) maps.videoFileIds.push(id);
          continue;
        }
        const id = randomUUID();
        maps.ids[model].set(source.id, id);
      }
    }
    for (const asset of Object.values(extraction.manifest.assets)) {
      if (asset.kind !== 'font') continue;
      if (asset.missing) {
        maps.paths.set(asset.sourcePath!, null);
        continue;
      }
      const stage = assets[asset.fileId];
      if (!stage) throw new BadRequestException('Archive font bytes are missing.');
      maps.paths.set(asset.sourcePath!, stage.path);
    }
    return maps;
  }

  private async _updateOrganization(
    tx: OrgImportTransaction,
    orgId: string,
    extraction: OrgArchiveExtraction,
  ): Promise<void> {
    const [source] = await readOrgDomainRows(extraction, 'organization');
    if (!source) throw new BadRequestException('Archive organization metadata is missing.');
    // Archives from before the organization profile carry none of its fields;
    // leave the destination's values alone instead of clearing them.
    const profile = Object.fromEntries(
      ORGANIZATION_PROFILE_FIELDS.filter((field) => field in source).map((field) => [
        field,
        source[field] ?? null,
      ])
    );
    await this._repository.updateOrganization(tx, orgId, {
      name: source.name,
      description: source.description,
      ...profile,
      streakSince: source.streakSince ? new Date(source.streakSince) : null,
      shortlink: source.shortlink,
      activeContentPackIdentifier: source.activeContentPackIdentifier,
      aiBudgetMonthlyCap: source.aiBudgetMonthlyCap,
      aiBudgetDailyCap: source.aiBudgetDailyCap,
      aiBudgetAlertThresholdPct: source.aiBudgetAlertThresholdPct,
    });
  }

  private async _importCustomRoles(
    tx: OrgImportTransaction,
    extraction: OrgArchiveExtraction,
    maps: ImportMaps,
    importer: User,
  ): Promise<void> {
    const roles: Record<string, unknown>[] = [];
    const assignments: Record<string, unknown>[] = [];
    for (const source of await readOrgDomainRows(extraction, 'customRoles')) {
      assertCustomRoleKey(source.key);
      const roleId = maps.roles.get(source.id)!;
      const rolePermissions: { permission: { resource: string; action: string } }[] = [];
      roles.push({
        id: roleId,
        organizationId: maps.organizationId,
        key: source.key,
        name: source.name,
        description: source.description,
        isSystem: false,
        createdAt: source.createdAt ? new Date(source.createdAt) : undefined,
        updatedAt: source.updatedAt ? new Date(source.updatedAt) : undefined,
      });
      for (const assignment of source.permissions || []) {
        const permissionId = maps.permissions.get(`${assignment.permission.resource}:${assignment.permission.action}`);
        if (!permissionId) throw new BadRequestException('Archive role permission is unavailable on this deployment.');
        assignments.push({ roleId, permissionId });
        rolePermissions.push({ permission: assignment.permission });
      }
      try {
        await this._roles.assertCanGrantPermissions(maps.organizationId, importer, rolePermissions);
      } catch (error) {
        if (error instanceof HttpException && error.getStatus() === HttpStatus.FORBIDDEN) {
          throw new HttpException(
            `Cannot import role ${JSON.stringify(source.name)}: ${error.message}`,
            HttpStatus.FORBIDDEN,
          );
        }
        throw error;
      }
    }
    if (roles.length) await this._repository.createManyModel(tx, 'appRole', roles);
    for (let offset = 0; offset < assignments.length; offset += INSERT_BATCH_SIZE) {
      await this._repository.createManyModel(tx, 'appRolePermission', assignments.slice(offset, offset + INSERT_BATCH_SIZE));
    }
  }

  private _mapJson(value: unknown, maps: ImportMaps): any {
    const rewritten = rewriteDocFileRefs(value, maps.files);
    const walk = (node: any, key = ''): any => {
      if (typeof node === 'string') {
        const sourcePath = maps.paths.has(node) ? node : stripAssetUrlQuery(node);
        return maps.paths.has(sourcePath) ? maps.paths.get(sourcePath) : node;
      }
      if (!node || typeof node !== 'object') return node;
      if (Array.isArray(node)) {
        if (key === 'integrations') return node.map((id) => maps.ids.Integration.get(id) ?? null);
        if (key === 'mentions') return node.map((id) => maps.users.get(id) || maps.ownerId);
        if (key === 'logoFileIds') return node.map((id) => maps.ids.File.get(id) ?? null);
        return node.map((item) => walk(item));
      }
      const result = Object.fromEntries(Object.entries(node).map(([childKey, item]) => {
        if (FILE_ID_KEYS.has(childKey) && typeof item === 'string' && maps.ids.File.has(item)) {
          return [childKey, maps.ids.File.get(item) ?? null];
        }
        return [childKey, walk(item, childKey)];
      }));
      for (const fileKey of FILE_ID_KEYS) {
        const sourceId = node[fileKey];
        if (typeof sourceId !== 'string' || !maps.ids.File.has(sourceId)) continue;
        const mapped = maps.ids.File.get(sourceId) ?? null;
        for (const paired of ['src', 'originalSrc', 'maskSrc', 'url', 'path']) {
          if (paired in node) result[paired] = mapped ? maps.paths.get(node[paired]) ?? node[paired] : null;
        }
      }
      return result;
    };
    return walk(rewritten);
  }

  private _mapRow(
    model: string,
    source: any,
    maps: ImportMaps,
    secrets: Map<string, string>,
  ): any {
    const definition = Prisma.dmmf.datamodel.models.find((candidate) => candidate.name === model);
    if (!definition) throw new BadRequestException(`Archive model ${model} is not supported.`);
    const row: Record<string, any> = { id: maps.ids[model].get(source.id) };
    for (const field of definition.fields) {
      if ((field.kind !== 'scalar' && field.kind !== 'enum') || field.name === 'id' || source[field.name] === undefined) continue;
      let value = source[field.name];
      if (field.kind === 'enum' && value !== null && !ENUM_VALUES.get(field.type)?.has(value)) {
        throw new BadRequestException(
          `Archive value ${JSON.stringify(value)} for ${model}.${field.name} is not supported by this version.`
        );
      }
      if (value !== null && field.type === 'DateTime') value = new Date(value);
      if (value !== null && field.type === 'Json') value = this._mapJson(value, maps);
      if (value !== null && field.type === 'Bytes') value = Buffer.from(value, 'base64');
      if (value !== null && field.type === 'BigInt') value = BigInt(value);
      row[field.name] = value;
    }
    if ('organizationId' in row) row.organizationId = maps.organizationId;
    if ('orgId' in row) row.orgId = maps.organizationId;
    for (const field of ['path', 'thumbnail', 'avatarUrl', 'src', 'maskSrc', 'url', 'originalUrl', 'shortUrl', 'signedUrl', 'picture']) {
      if (typeof row[field] === 'string' && maps.paths.has(row[field])) row[field] = maps.paths.get(row[field]);
    }

    const relatedFields = new Set(definition.fields.flatMap((field) => field.relationFromFields || []));
    for (const relation of definition.fields) {
      if (fieldIsScalarRelation(relation)) {
        for (let index = 0; index < relation.relationFromFields!.length; index++) {
          const field = relation.relationFromFields![index];
          const old = row[field];
          if (old === null || old === undefined || old === '') continue;
          if (relation.type === 'Organization') {
            row[field] = maps.organizationId;
            continue;
          }
          if (relation.type === 'User') {
            row[field] = maps.users.get(old) || maps.ownerId;
            continue;
          }
          const mapped = maps.ids[relation.type]?.get(old);
          if (mapped === undefined) {
            // File rows excluded from the archive (trash, Template Store submissions) have no
            // mapping at all. Optional references are cleared instead of aborting the import;
            // the required FileUsageEvent.fileId case is filtered out in _importModel.
            if (relation.type === 'File') {
              if (definition.fields.find((candidate) => candidate.name === field)?.isRequired) {
                throw new BadRequestException(`Required asset for ${model}.${field} is missing.`);
              }
              row[field] = null;
              continue;
            }
            throw new BadRequestException(`Could not remap ${model}.${field}.`);
          }
          if (mapped === null && definition.fields.find((candidate) => candidate.name === field)?.isRequired) {
            throw new BadRequestException(`Required asset for ${model}.${field} is missing.`);
          }
          row[field] = mapped;
        }
      }
    }
    for (const field of USER_FIELDS) {
      if (!relatedFields.has(field) && field in row && row[field]) {
        row[field] = maps.users.get(row[field]) || maps.ownerId;
      }
    }
    if (model === 'ShortLink' && row.postId) row.postId = maps.ids.Post.get(row.postId) ?? null;
    for (const field of ['defaultFolderId', 'storageRootFolderId']) {
      if (field in row && row[field]) row[field] = maps.ids.FileFolder.get(row[field]) ?? null;
    }
    for (const field of ['introFileId', 'outroFileId']) {
      if (field in row && row[field]) row[field] = maps.ids.File.get(row[field]) ?? null;
    }
    if (model === 'CampaignItem') {
      const target = {
        POST: 'Post',
        INTEGRATION: 'Integration',
        ORG_VPN_CONFIG: 'OrgVpnConfig',
        AI_ORG_PROVIDER_CONFIG: 'AIOrgProviderConfig',
        AI_BRAND_PROFILE: 'AIBrandProfile',
        STORAGE_PROVIDER_CONFIG: 'StorageProviderConfig',
        FILE: 'File',
        SETS: 'Sets',
        SIGNATURES: 'Signatures',
      }[row.entityType as string];
      if (target) row.entityId = maps.ids[target]?.get(row.entityId) ?? null;
    }
    if (model === 'FileFolder') row.storageProviderId = null;
    if (model === 'CalendarShare') row.scope = source.scope;
    if (model === 'AIPromptTemplate') row.globalKey = null;
    if (model === 'AIBrandProfile' && Array.isArray(row.customFonts)) {
      const stagedPaths = new Set(maps.paths.values());
      row.customFonts = row.customFonts.filter((font: any) => {
        if (typeof font?.path !== 'string' || !font.path) return false;
        return !maps.strictFontMapping || stagedPaths.has(font.path);
      });
    }
    if (model === 'File') {
      row.thumbnail = null;
      row.thumbnailTimestamp = null;
      // The archive carries only File.path bytes, not a retained original TIFF
      // from the legacy backfill, so keeping a foreign source path would leave
      // a dangling global storage reference that blocks source cleanup.
      if (
        row.metadata &&
        typeof row.metadata === 'object' &&
        !Array.isArray(row.metadata) &&
        'originalTiffPath' in row.metadata
      ) {
        const metadata = {
          ...(row.metadata as Record<string, unknown>),
        };
        delete metadata.originalTiffPath;
        row.metadata = metadata;
      }
      // Imported assets are staged through the platform base
      // (`_stageAssets` → `getLocalAdapterForOrg`), so their bytes are not on
      // the archived BYO backend the exported row pointed at.
      row.storageProviderId = null;
      // The archive carries only File.path bytes, not a separately stored
      // generated poster; drop the source URL so the imported row does not
      // keep a dangling cross-organization storage reference.
      if (
        row.metadata &&
        typeof row.metadata === 'object' &&
        !Array.isArray(row.metadata) &&
        'generatedPosterUrl' in row.metadata
      ) {
        const metadata = {
          ...(row.metadata as Record<string, unknown>),
        };
        delete metadata.generatedPosterUrl;
        row.metadata = metadata;
      }
    }

    for (const field of ORG_PORTABILITY_SECRET_FIELDS[model] || []) {
      const value = secrets.get(`${model}:${source.id}:${field}`);
      row[field] = value !== undefined
        ? this._encryption.encrypt(value)
        : definition.fields.find((candidate) => candidate.name === field)?.isRequired ? '' : null;
    }
    for (const field of ORG_PORTABILITY_REGENERATED_TOKEN_FIELDS[model] || []) {
      if (model === 'CommsProviderConfig') row[field] = randomBytes(24).toString('base64url');
      else if (model === 'AnalyticsShare' || model === 'CalendarShare' || model === 'DesignShare') row[field] = randomBytes(32).toString('hex');
      else row[field] = null;
    }
    if (model === 'Integration') Object.assign(row, { disabled: true, inBetweenSteps: false, refreshNeeded: false });
    if (model === 'AutoPost') row.active = false;
    if (model === 'Plugs') row.activated = false;
    if (model === 'Post' && row.state !== 'PUBLISHED') row.state = 'DRAFT';
    if (model === 'Campaign') row.shareEnabled = false;
    if (model === 'CalendarShare') {
      row.scopeKey = source.scope === 'CAMPAIGN'
        ? `campaign:${row.campaignId}`
        : source.scope === 'BRAND' ? `brand:${row.brandId}` : 'all';
    }
    if (model === 'AnalyticsShare' || model === 'CalendarShare' || model === 'DesignShare') row.enabled = false;
    if (PROVIDER_CONFIGS.has(model)) {
      if ('enabled' in row) row.enabled = false;
      if ('isActive' in row) row.isActive = false;
      if ('mounted' in row) row.mounted = false;
    }
    for (const field of ['doc', 'config', 'brief', 'content', 'metadata', 'extraConfig', 'settings', 'additionalSettings', 'knowledge', 'data', 'inputJson', 'provenance']) {
      if (typeof row[field] === 'string') {
        const text = row[field].trim();
        if (text.startsWith('{') || text.startsWith('[')) {
          try {
            row[field] = JSON.stringify(this._mapJson(JSON.parse(row[field]), maps));
          } catch {
            // Ordinary text is not a JSON carrier.
          }
        }
      }
    }
    return row;
  }

  private _dependencyRows(model: string, rows: any[]): any[] {
    const definition = Prisma.dmmf.datamodel.models.find((candidate) => candidate.name === model);
    const selfRelation = definition?.fields.find((field) => field.type === model && field.relationFromFields?.length);
    const parentField = selfRelation?.relationFromFields?.[0];
    if (!parentField) return rows;
    const byId = new Map(rows.map((row) => [row.id, row]));
    const depth = (row: any, seen = new Set<string>()): number => {
      const parent = row[parentField];
      if (!parent || !byId.has(parent) || seen.has(row.id)) return 0;
      seen.add(row.id);
      return 1 + depth(byId.get(parent), seen);
    };
    return [...rows].sort((a, b) => depth(a) - depth(b));
  }

  // Every archive member collapses onto the destination organization owner, so rows
  // that were distinct on a user-keyed unique constraint in the source can collide on
  // the same destination key. A source archive already satisfies its own unique
  // constraints, which makes any collision after remapping a duplicate: keep the
  // first row for each complete (no-null) unique key and drop the rest. Postgres
  // treats NULLs as distinct in unique indexes, so keys containing NULL cannot
  // collide and are left alone.
  private _dedupeUniqueRows(model: string, rows: Record<string, any>[]): Record<string, any>[] {
    const definition = Prisma.dmmf.datamodel.models.find((candidate) => candidate.name === model);
    const uniqueFields = definition?.uniqueFields || [];
    if (!uniqueFields.length) return rows;
    const seen = new Set<string>();
    return rows.filter((row) => {
      const keys: string[] = [];
      for (const fields of uniqueFields) {
        let complete = true;
        const parts: string[] = [];
        for (const field of fields) {
          const value = row[field];
          if (value === null || value === undefined) {
            complete = false;
            break;
          }
          parts.push(`${field}=${JSON.stringify(value)}`);
        }
        if (complete) keys.push(parts.join('\u0000'));
      }
      if (!keys.length) return true;
      if (keys.some((key) => seen.has(key))) return false;
      for (const key of keys) seen.add(key);
      return true;
    });
  }

  private async _importModel(
    tx: OrgImportTransaction,
    model: string,
    extraction: OrgArchiveExtraction,
    maps: ImportMaps,
    secrets: Map<string, string>,
  ): Promise<{ collapsed: number; skipped: number }> {
    const mappedRows: Record<string, unknown>[] = [];
    let skipped = 0;
    for (const source of this._dependencyRows(model, await readOrgDomainRows(extraction, model))) {
      if (model === 'File' && !maps.files.has(source.id)) continue;
      // A usage event is historical detail; its File may be missing bytes, trash, or a Template
      // Store submission render that was excluded from the archive. Required fileId rows cannot
      // be imported without that File, so drop the event rather than failing the whole import.
      if (model === 'FileUsageEvent' && !maps.files.has(source.fileId)) continue;
      if (model === 'StorageProviderConfig' && source.type === 'LOCAL' && maps.defaultLocalProviderId) continue;
      // Chat links bind one member to their external chat identity. Every source
      // member collapses onto the destination organization owner, and no archive
      // carries an identity mapping that could safely re-bind those rows, so
      // importing any of them would attach someone else's chat account to the
      // owner. Skip them entirely; imported members (including the owner) re-link
      // from Settings.
      if (model === 'CommsUserLink') {
        skipped++;
        continue;
      }
      const row = this._mapRow(model, source, maps, secrets);
      if (model === 'File') {
        const stage = maps.files.get(source.id)!;
        row.path = stage.path;
        row.fileSize = Number(extraction.manifest.assets[source.id].size);
        const primaryProviderId =
          typeof row.storageProviderId === 'string'
            ? row.storageProviderId
            : null;
        const thumbnail =
          typeof row.thumbnail === 'string' ? row.thumbnail : null;
        const poster = generatedPosterUrlFromMetadata(row.metadata);
        const originalTiffPath = originalTiffPathFromMetadata(row.metadata);
        const secondaryPaths = [
          ...new Set(
            [thumbnail, poster, originalTiffPath].filter(
              (path): path is string => !!path
            )
          ),
        ].filter((path) => path !== stage.path);
        let owners = new Map<string, string | null>();
        let unresolvedIdentity = false;
        if (
          secondaryPaths.length &&
          typeof this._storage?.resolveStorageConfigIdsForPaths === 'function'
        ) {
          try {
            owners = await this._storage.resolveStorageConfigIdsForPaths(
              maps.organizationId,
              secondaryPaths,
            );
          } catch (err) {
            unresolvedIdentity = true;
            this._logger.warn(
              `Organization import could not resolve secondary storage owners; importing unresolved identity guard: ${(err as Error)?.message}`,
            );
          }
        }
        const entryProvider = (path: string | null | undefined): string | null => {
          if (!path) return null;
          if (path === stage.path) return primaryProviderId;
          return owners.has(path) ? owners.get(path) ?? null : primaryProviderId;
        };
        const providerIds = [
          ...new Set(
            [stage.path, thumbnail, poster, originalTiffPath]
              .filter((path): path is string => typeof path === 'string' && !!path)
              .map((path) => entryProvider(path))
              .filter((id): id is string => typeof id === 'string' && !!id),
          ),
        ];
        let metadataMap = new Map<string, StorageConfigIdentityMetadata>();
        if (
          !unresolvedIdentity &&
          providerIds.length &&
          typeof this._storage?.getStorageIdentityMetadataForConfigs ===
            'function'
        ) {
          try {
            metadataMap =
              await this._storage.getStorageIdentityMetadataForConfigs(
                maps.organizationId,
                providerIds,
              );
          } catch (err) {
            unresolvedIdentity = true;
            this._logger.warn(
              `Organization import could not resolve storage identity metadata; importing unresolved identity guard: ${(err as Error)?.message}`,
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
          row.storageIdentityKeys = [unresolvedStorageIdentityKey()];
        } else {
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
          const objectOptions = new Map<
            string,
            StoredStorageObjectIdentityOptions
          >();
          objectOptions.set(stage.path, makeOptions(primaryProviderId));
          for (const path of secondaryPaths) {
            objectOptions.set(path, makeOptions(entryProvider(path)));
          }
          let storagePrefixes: string[] | undefined;
          if (
            secondaryPaths.length &&
            typeof this._storage?.getOrgStoragePublicPrefixes === 'function'
          ) {
            try {
              const prefixes = await this._storage.getOrgStoragePublicPrefixes(
                maps.organizationId,
              );
              if (Array.isArray(prefixes)) storagePrefixes = prefixes;
            } catch (err) {
              this._logger.warn(
                `Organization import could not resolve storage prefixes; external thumbnail/poster URLs may remain keyed: ${(err as Error)?.message}`,
              );
            }
          }
          const identityOptions: StoredStorageIdentityOptions = {
            ...makeOptions(primaryProviderId),
            objectOptions,
            ...(storagePrefixes ? { storagePrefixes } : {}),
          };
          row.storageIdentityKeys = storedFileStorageIdentityKeys(
            maps.organizationId,
            stage.path,
            thumbnail,
            poster,
            identityOptions,
            originalTiffPath,
          );
        }
      }
      if (['Design', 'DesignVersion', 'DesignTemplate'].includes(model) && row.doc) {
        try {
          assertSupportedDesignerDocVersion(row.doc);
        } catch (error) {
          throw new BadRequestException((error as Error).message);
        }
        row.doc = this._designerDoc.assignIdsAndNormalize(
          this._designerDoc.stripIds(this._mapJson(row.doc, maps)),
        );
      }
      mappedRows.push(row);
    }
    const rows = this._dedupeUniqueRows(model, mappedRows);
    for (let offset = 0; offset < rows.length; offset += INSERT_BATCH_SIZE) {
      await this._repository.createManyModel(tx, lowerFirst(model), rows.slice(offset, offset + INSERT_BATCH_SIZE));
    }
    return { collapsed: mappedRows.length - rows.length, skipped };
  }

  private async _mapMembers(
    extraction: OrgArchiveExtraction,
    maps: ImportMaps,
  ): Promise<MemberInvite[]> {
    const invites: MemberInvite[] = [];
    for (const membership of await readOrgDomainRows(extraction, 'members')) {
      const email = String(membership.user?.email || '').toLowerCase();
      if (!email) throw new BadRequestException('Archive member has no email.');
      maps.users.set(membership.userId, maps.ownerId);
      if (membership.disabled || email === maps.ownerEmail) continue;
      const customRole = maps.roles.get(membership.roleId);
      const roleKey = membership.roleRef?.key === 'owner' ? 'admin' : membership.roleRef?.key;
      const roleId = customRole || maps.systemRoles.get(roleKey || 'member');
      if (!roleId) throw new BadRequestException('Archive member role is unavailable on this deployment.');
      invites.push({ email, roleId });
    }
    return invites;
  }

  private async _importRelations(
    tx: OrgImportTransaction,
    extraction: OrgArchiveExtraction,
    maps: ImportMaps,
  ): Promise<void> {
    const tagRows = (await readOrgDomainRows(extraction, 'tagsPosts')).map((source) => ({
      postId: maps.ids.Post.get(source.postId),
      tagId: maps.ids.Tags.get(source.tagId),
      createdAt: source.createdAt ? new Date(source.createdAt) : undefined,
      updatedAt: source.updatedAt ? new Date(source.updatedAt) : undefined,
    }));
    for (let offset = 0; offset < tagRows.length; offset += INSERT_BATCH_SIZE) {
      await this._repository.createManyModel(tx, 'tagsPosts', tagRows.slice(offset, offset + INSERT_BATCH_SIZE));
    }
    // Every archive member maps to the destination owner, so several members'
    // read rows for one post collapse onto the same (userId, postId) unique
    // key. Keep the earliest read state for each mapped target.
    const commentReadsByKey = new Map<string, {
      id: string;
      postId: string | null | undefined;
      userId: string;
      lastReadAt: Date;
      lastReadCount: number;
      updatedAt: Date | undefined;
    }>();
    for (const source of await readOrgDomainRows(extraction, 'postCommentRead')) {
      const row = {
        id: randomUUID(),
        postId: maps.ids.Post.get(source.postId),
        userId: maps.users.get(source.userId) || maps.ownerId,
        lastReadAt: new Date(source.lastReadAt),
        lastReadCount: source.lastReadCount,
        updatedAt: source.updatedAt ? new Date(source.updatedAt) : undefined,
      };
      const key = `${row.postId}:${row.userId}`;
      const existing = commentReadsByKey.get(key);
      if (!existing || row.lastReadAt < existing.lastReadAt) {
        commentReadsByKey.set(key, row);
      }
    }
    const commentReads = [...commentReadsByKey.values()];
    for (let offset = 0; offset < commentReads.length; offset += INSERT_BATCH_SIZE) {
      await this._repository.createManyModel(tx, 'postCommentRead', commentReads.slice(offset, offset + INSERT_BATCH_SIZE));
    }
    // NotificationRead is the legacy read/tombstone table (readAt is NOT NULL).
    // Legacy imported Notifications have recipientScoped=false, so a notification
    // with no read row for the destination owner is visible and unread through
    // the legacy fallback. Every archive member maps to the destination owner:
    // collapse rows onto that key, keep the notification visible if any
    // recipient kept it live, preserve a tombstone when every recipient deleted
    // it, prefer a real read/deleted marker over an unread placeholder, and skip
    // placeholders entirely when they are the only rows.
    const collapsedNotificationReads = new Map<string, {
      id: string;
      notificationId: string | undefined;
      userId: string;
      readAt: Date | undefined;
      deletedAt: Date | undefined;
      hasLiveRow: boolean;
    }>();
    for (const source of await readOrgDomainRows(extraction, 'notificationRead')) {
      const readAt = source.readAt ? new Date(source.readAt) : undefined;
      const deletedAt = source.deletedAt ? new Date(source.deletedAt) : undefined;
      const notificationId = maps.ids.Notifications.get(source.notificationId);
      const userId = maps.users.get(source.userId) || maps.ownerId;
      const key = `${notificationId}:${userId}`;
      const existing = collapsedNotificationReads.get(key);
      if (!existing) {
        collapsedNotificationReads.set(key, {
          id: randomUUID(),
          notificationId,
          userId,
          readAt,
          deletedAt,
          hasLiveRow: !deletedAt,
        });
        continue;
      }
      if (!existing.readAt && readAt) existing.readAt = readAt;
      if (!existing.deletedAt && deletedAt) existing.deletedAt = deletedAt;
      if (!deletedAt) existing.hasLiveRow = true;
    }
    const notificationReads = [...collapsedNotificationReads.values()]
      .filter((row) => row.readAt || row.deletedAt)
      .map(({ hasLiveRow, ...row }) => ({
        ...row,
        deletedAt: hasLiveRow ? undefined : row.deletedAt,
      }));
    for (let offset = 0; offset < notificationReads.length; offset += INSERT_BATCH_SIZE) {
      await this._repository.createManyModel(tx, 'notificationRead', notificationReads.slice(offset, offset + INSERT_BATCH_SIZE));
    }
    // NotificationDelivery carries recipient scoping plus per-user read/delete
    // state for head-written notifications; older archives omit this domain.
    // Every archive member maps to the destination owner: collapse rows onto
    // that key, keep a notification visible if any delivered recipient kept it
    // live, and preserve a tombstone when every recipient deleted it.
    const collapsedNotificationDeliveries = new Map<string, {
      id: string;
      notificationId: string;
      userId: string;
      readAt: Date | undefined;
      deletedAt: Date | undefined;
    }>();
    for (const source of await readOrgDomainRows(extraction, 'notificationDelivery')) {
      const notificationId = maps.ids.Notifications.get(source.notificationId);
      if (!notificationId) continue;
      const userId = maps.users.get(source.userId) || maps.ownerId;
      const readAt = source.readAt ? new Date(source.readAt) : undefined;
      const deletedAt = source.deletedAt ? new Date(source.deletedAt) : undefined;
      const key = `${notificationId}:${userId}`;
      const existing = collapsedNotificationDeliveries.get(key);
      if (!existing) {
        collapsedNotificationDeliveries.set(key, {
          id: randomUUID(),
          notificationId,
          userId,
          readAt,
          deletedAt,
        });
        continue;
      }
      if (existing.deletedAt && !deletedAt) existing.deletedAt = undefined;
      if (!existing.readAt && readAt) existing.readAt = readAt;
    }
    const notificationDeliveries = [...collapsedNotificationDeliveries.values()];
    for (let offset = 0; offset < notificationDeliveries.length; offset += INSERT_BATCH_SIZE) {
      await this._repository.createManyModel(tx, 'notificationDelivery', notificationDeliveries.slice(offset, offset + INSERT_BATCH_SIZE));
    }
    const webhooks = new Map<string, string[]>();
    for (const source of await readOrgDomainRows(extraction, 'integrationWebhooks')) {
      const webhookId = maps.ids.Webhooks.get(source.webhookId);
      const integrationId = maps.ids.Integration.get(source.integrationId);
      if (!webhookId || !integrationId) continue;
      webhooks.set(webhookId, [...(webhooks.get(webhookId) || []), integrationId]);
    }
    for (const [webhookId, integrationIds] of webhooks) {
      await this._repository.connectIntegrationWebhooks(tx, webhookId, integrationIds);
    }
  }

  private async _sendInvitations(
    orgId: string,
    actorId: string,
    invites: MemberInvite[],
  ): Promise<InvitationReport> {
    const actor = { id: actorId, isSuperAdmin: false } as User;
    const report: InvitationReport = { sent: 0, skipped: [] };
    for (const invite of invites) {
      try {
        // The importer's own role ceiling applies exactly as it does to a normal
        // team invite. An archive role above that ceiling is skipped and reported
        // for the owner instead of being issued with the importer's authority.
        await this._roles.assertCanAssignRole(orgId, actor, invite.roleId);
      } catch (error) {
        report.skipped.push({
          email: invite.email,
          roleId: invite.roleId,
          reason: `Role is not assignable by the importer: ${safeError(error)}`,
        });
        continue;
      }
      try {
        await this._organizations.inviteTeamMember(orgId, actor, {
          email: invite.email,
          roleId: invite.roleId,
          sendEmail: true,
        });
        report.sent++;
      } catch (error) {
        report.skipped.push({ email: invite.email, roleId: invite.roleId, reason: safeError(error) });
      }
    }
    if (report.skipped.length) {
      this._logger.warn(`Organization import skipped ${report.skipped.length} of ${invites.length} invitations.`);
    }
    return report;
  }

  private async _regenerateThumbnails(jobId: string, orgId: string, fileIds: string[]): Promise<void> {
    for (const fileId of fileIds) {
      try {
        await inngest.send({
          name: 'media/video-thumbnail.generate',
          data: { organizationId: orgId, fileId },
          id: `org-portability-thumbnail-${jobId}-${fileId}`,
        });
      } catch (error) {
        this._logger.warn(`Imported video thumbnail scheduling failed for ${jobId}: ${safeError(error)}`);
      }
    }
  }
}

const fieldIsScalarRelation = (
  field: Prisma.DMMF.Field,
): boolean => field.kind === 'object' && !!field.relationFromFields?.length;
