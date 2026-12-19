import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { Readable } from 'stream';
import { createHash } from 'crypto';
import { strFromU8, unzipSync } from 'fflate';
import {
  ORG_PORTABILITY_BATCH_SIZE,
  ORG_PORTABILITY_CLAIM_HEARTBEAT_MS,
  ORG_PORTABILITY_CLAIM_STALE_MS,
  ORG_PORTABILITY_JOB_TTL_HOURS,
  ORG_PORTABILITY_MAX_ARCHIVE_BYTES,
  orgPortabilityMaxArchiveBytes,
} from './org-portability.types';
import {
  createOrgArchiveKey,
  decryptOrgSecretRefs,
  unwrapOrgArchiveKey,
  wrapOrgArchiveKey,
} from './org-portability.crypto';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';

const redis = new Map<string, string>();
vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: {
    set: vi.fn(async (key: string, value: string) => {
      redis.set(key, value);
      return 'OK';
    }),
    getdel: vi.fn(async (key: string) => {
      const value = redis.get(key) ?? null;
      redis.delete(key);
      return value;
    }),
  },
}));
const inngestMock = vi.hoisted(() => ({
  enabled: false,
  send: vi.fn(),
}));
vi.mock('@postmill-ai/nestjs-libraries/inngest/inngest.client', () => ({
  inngest: { send: inngestMock.send },
  isInngestEnabled: () => inngestMock.enabled,
}));

import { OrgPortabilityService } from './org-portability.service';

const dirs: string[] = [];
const previousSpool = process.env.ORG_PORTABILITY_SPOOL_DIR;
const passphrase = 'service test passphrase';

const makeService = () => {
  const archiveKey = createOrgArchiveKey();
  const job: any = {
    id: 'job-1',
    organizationId: 'org-1',
    ownerId: 'owner-1',
    kind: 'export',
    status: 'processing',
    progress: { keyWrap: wrapOrgArchiveKey(archiveKey, passphrase) },
    archiveKeyCiphertext: archiveKey.toString('base64'),
    claimToken: 'previous-claim',
    archiveSha256: null,
    spoolPath: null,
    expiresAt: new Date(Date.now() + 60_000),
    error: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const fileRows = [1, 2].map((number) => ({
    id: `file-${number}`,
    organizationId: 'org-1',
    type: 'image',
    path: `https://cdn.example.test/shared.png?signature=secret-${number}`,
    fileSize: 11,
    folderId: null,
    metadata: { mime: 'image/png' },
  }));
  const repository = {
    isOwner: vi.fn(async () => true),
    createExportJob: vi.fn(),
    getOwnedJob: vi.fn(async () => job),
    listOwnedJobs: vi.fn(async () => [job]),
    claimExportJob: vi.fn(async () => ({ count: 1 })),
    renewExportClaim: vi.fn(async () => ({ count: 1 })),
    getJob: vi.fn(async () => job),
    completeExportJob: vi.fn(async (_id: string, update: any, _claimToken: string) => {
      Object.assign(job, update, { status: 'completed', archiveKeyCiphertext: null, claimToken: null });
      return { count: 1 };
    }),
    failExportJob: vi.fn(async (_id: string, error: string, _claimToken: string | null) => {
      Object.assign(job, { status: 'failed', error, archiveKeyCiphertext: null, claimToken: null });
      return { count: 1 };
    }),
    expireJobs: vi.fn(async () => []),
    spoolPaths: vi.fn(async () => []),
    expiredArchives: vi.fn(async () => []),
    clearExpiredArchive: vi.fn(async () => ({ count: 1 })),
    recordExpiredArchiveFailure: vi.fn(async () => ({ count: 1 })),
    staleExportJobs: vi.fn(async () => []),
    organization: vi.fn(async () => ({ id: 'org-1', name: 'Example Org', description: null })),
    members: vi.fn(async () => []),
    customRoles: vi.fn(async () => []),
    modelBatch: vi.fn(async (model: string) => {
      if (model === 'integration') return [{
        id: 'integration-1',
        organizationId: 'org-1',
        name: 'Instagram',
        token: 'v2:encrypted-provider-token',
        refreshToken: 'legacy-plaintext-refresh-token',
      }];
      if (model === 'file') return fileRows;
      return [];
    }),
    relatedBatch: vi.fn(async () => []),
    integrationWebhookPairs: vi.fn(async () => [{ integrationId: 'integration-1', webhookId: 'webhook-1' }]),
    files: vi.fn(async () => fileRows),
    brandFonts: vi.fn(async () => []),
  };
  const adapter = {
    readFileStream: vi.fn(async () => Readable.from([Buffer.from('hello '), Buffer.from('world')])),
  };
  const storageService = {
    resolveAdapterForFolder: vi.fn(async () => adapter),
    resolveAdapterForFile: vi.fn(async () => ({ adapter, configId: null })),
    getLocalAdapterForOrg: vi.fn(async () => adapter),
  };
  const encryption = {
    encrypt: vi.fn((value: string) => value),
    decrypt: vi.fn((value: string) => {
      if (value === 'v2:encrypted-provider-token') return 'plain-provider-token';
      if (value === 'v2:unreadable') throw new Error('decrypt failed');
      return value;
    }),
  };
  const audit = { record: vi.fn(async () => undefined) };
  const service = new OrgPortabilityService(
    repository as any,
    storageService as any,
    encryption as any,
    audit as any,
  );
  return { service, repository, adapter, job, audit, encryption };
};

beforeEach(() => {
  redis.clear();
  const dir = mkdtempSync(path.join(tmpdir(), 'org-export-service-'));
  dirs.push(dir);
  process.env.ORG_PORTABILITY_SPOOL_DIR = dir;
});

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  if (previousSpool === undefined) delete process.env.ORG_PORTABILITY_SPOOL_DIR;
  else process.env.ORG_PORTABILITY_SPOOL_DIR = previousSpool;
  inngestMock.enabled = false;
  vi.clearAllMocks();
});

describe('OrgPortabilityService export', () => {
  it('writes a sanitized encrypted archive with deduplicated assets and one-time downloads', async () => {
    const { service, repository, adapter, job } = makeService();
    await service.processExport(job.id);

    expect(repository.completeExportJob).toHaveBeenCalled();
    const entries = unzipSync(readFileSync(job.spoolPath));
    const manifest = JSON.parse(strFromU8(entries['manifest.json']));
    expect(manifest.schema).toBe('postmill.org-export.v1.1');
    expect(manifest.counts.Integration).toBe(1);
    expect(manifest.counts.integrationWebhooks).toBe(1);
    expect(manifest.counts.File).toBe(2);
    expect(manifest.counts.assets).toBe(1);
    expect(Object.keys(entries).filter((name) => name.startsWith('assets/'))).toHaveLength(1);
    expect(statSync(job.spoolPath).mode & 0o777).toBe(0o600);

    const integration = strFromU8(entries['domains/Integration.ndjson']);
    expect(manifest.domains.Integration).toBe(createHash('sha256').update(integration).digest('hex'));
    expect(integration).toContain('"token":null');
    expect(integration).not.toContain('plain-provider-token');
    expect(strFromU8(entries['domains/File.ndjson'])).not.toContain('signature=secret');
    const archiveKey = unwrapOrgArchiveKey(manifest.crypto, passphrase);
    expect(decryptOrgSecretRefs(manifest.crypto.secrets, archiveKey)).toEqual([{
      model: 'Integration',
      id: 'integration-1',
      field: 'token',
      value: 'plain-provider-token',
    }, {
      model: 'Integration',
      id: 'integration-1',
      field: 'refreshToken',
      value: 'legacy-plaintext-refresh-token',
    }]);
    expect(strFromU8(entries['domains/Integration.ndjson'])).not.toContain('legacy-plaintext-refresh-token');

    const download = await service.issueDownload('org-1', 'owner-1', job.id);
    const token = download.url.split('/').pop()!;
    expect((await service.consumeDownload(token)).id).toBe(job.id);
    await expect(service.consumeDownload(token)).rejects.toThrow('expired or already used');
    expect(adapter.readFileStream).toHaveBeenCalledTimes(2);
  });

  it('heartbeats a live export claim across the stale threshold and keeps its paths claim-scoped', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const { service, repository, job } = makeService();
      const fileRows = [1, 2].map((number) => ({
        id: `file-${number}`,
        organizationId: 'org-1',
        type: 'image',
        path: `https://cdn.example.test/shared.png?signature=secret-${number}`,
        fileSize: 11,
        folderId: null,
        metadata: { mime: 'image/png' },
      }));
      let releaseFiles!: () => void;
      const filesGate = new Promise<void>((resolve) => {
        releaseFiles = resolve;
      });
      repository.files.mockImplementation(async () => {
        await filesGate;
        return fileRows;
      });

      const pending = service.processExport(job.id);
      while (!repository.files.mock.calls.length) await vi.advanceTimersByTimeAsync(1);
      const claimToken = repository.claimExportJob.mock.calls[0][1] as string;

      await vi.advanceTimersByTimeAsync(ORG_PORTABILITY_CLAIM_STALE_MS);
      expect(repository.renewExportClaim.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(repository.renewExportClaim).toHaveBeenCalledWith(job.id, claimToken);
      expect(repository.completeExportJob).not.toHaveBeenCalled();

      releaseFiles();
      await pending;
      expect(repository.completeExportJob).toHaveBeenCalledWith(
        job.id,
        expect.objectContaining({
          spoolPath: path.join(process.env.ORG_PORTABILITY_SPOOL_DIR!, `${job.id}.${claimToken}.zip`),
        }),
        claimToken,
      );
      const renewals = repository.renewExportClaim.mock.calls.length;
      await vi.advanceTimersByTimeAsync(ORG_PORTABILITY_CLAIM_HEARTBEAT_MS * 2);
      expect(repository.renewExportClaim).toHaveBeenCalledTimes(renewals);
    } finally {
      vi.useRealTimers();
    }
  });

  it('writes notification delivery rows into their relation domain', async () => {
    const { service, repository, job } = makeService();
    repository.relatedBatch.mockImplementation(async (model: string) => {
      if (model !== 'notificationDelivery') return [];
      return [{
        id: 'delivery-1',
        notificationId: 'notification-1',
        userId: 'member-1',
        readAt: null,
        deletedAt: '2026-01-03T00:00:00.000Z',
      }];
    });

    await service.processExport(job.id);

    const entries = unzipSync(readFileSync(job.spoolPath));
    const manifest = JSON.parse(strFromU8(entries['manifest.json']));
    expect(manifest.counts.notificationDelivery).toBe(1);
    expect(JSON.parse(strFromU8(entries['domains/notificationDelivery.ndjson']))).toMatchObject({
      id: 'delivery-1',
      notificationId: 'notification-1',
      userId: 'member-1',
      deletedAt: '2026-01-03T00:00:00.000Z',
    });
  });

  it('builds the File domain and asset inventory from one files snapshot', async () => {
    const { service, repository, adapter, job } = makeService();
    const snapshot = [{
      id: 'file-snapshot',
      organizationId: 'org-1',
      type: 'image',
      path: 'https://cdn.example.test/snapshot.png',
      fileSize: 11,
      folderId: null,
      metadata: { mime: 'image/png' },
    }];
    repository.files.mockResolvedValue(snapshot);
    repository.modelBatch.mockImplementation(async (model: string) => {
      if (model === 'file') {
        return [...snapshot, {
          id: 'file-uploaded-later',
          organizationId: 'org-1',
          type: 'image',
          path: 'https://cdn.example.test/later.png',
          fileSize: 11,
          folderId: null,
          metadata: { mime: 'image/png' },
        }];
      }
      return [];
    });

    await service.processExport(job.id);

    const entries = unzipSync(readFileSync(job.spoolPath));
    const manifest = JSON.parse(strFromU8(entries['manifest.json']));
    const fileDomain = strFromU8(entries['domains/File.ndjson']).trim().split('\n').map((line) => JSON.parse(line));
    expect(fileDomain.map((row) => row.id)).toEqual(['file-snapshot']);
    expect(manifest.counts.File).toBe(1);
    expect(Object.keys(manifest.assets)).toEqual(['file-snapshot']);
    expect(adapter.readFileStream).toHaveBeenCalledTimes(1);
    expect(repository.modelBatch.mock.calls.filter(([model]) => model === 'file')).toHaveLength(0);
  });

  it('recovers a legacy Skool cookie JWT and skips unreadable secrets instead of failing', async () => {
    const previousSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = 'org-export-legacy-secret';
    try {
      const { service, repository, job } = makeService();
      const legacyJwt = AuthService.signJWT({
        client_id: 'client-1',
        auth_token: 'cookie-secret',
      });
      repository.modelBatch.mockImplementation(async (model: string) => {
        if (model !== 'integration') return [];
        return [{
          id: 'integration-1',
          organizationId: 'org-1',
          name: 'Skool',
          token: 'v2:unreadable',
          refreshToken: '',
          customInstanceDetails: legacyJwt,
        }];
      });

      await service.processExport(job.id);

      expect(repository.failExportJob).not.toHaveBeenCalled();
      expect(repository.completeExportJob).toHaveBeenCalled();
      const entries = unzipSync(readFileSync(job.spoolPath));
      const manifest = JSON.parse(strFromU8(entries['manifest.json']));
      expect(manifest.counts.Integration).toBe(1);
      const archiveKey = unwrapOrgArchiveKey(manifest.crypto, passphrase);
      expect(decryptOrgSecretRefs(manifest.crypto.secrets, archiveKey)).toEqual([{
        model: 'Integration',
        id: 'integration-1',
        field: 'customInstanceDetails',
        value: JSON.stringify({ client_id: 'client-1', auth_token: 'cookie-secret' }),
      }]);
      expect(strFromU8(entries['domains/Integration.ndjson'])).not.toContain('cookie-secret');
    } finally {
      if (previousSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = previousSecret;
    }
  });

  it('inventories custom brand fonts through base storage with path sanitization and deduplication', async () => {
    const { service, repository, adapter, job } = makeService();
    repository.brandFonts.mockResolvedValue([{
      id: 'brand-1',
      customFonts: [{
        fileId: 'font-upload-1',
        family: 'Custom Font',
        path: 'https://cdn.example.test/custom.ttf?signature=secret',
      }, {
        fileId: 'metadata-only-font',
        family: 'Metadata Only',
      }, {
        fileId: 'unsupported-font',
        family: 'Unsupported',
        path: '/fonts/legacy.svg',
      }],
    }]);

    await service.processExport(job.id);

    const entries = unzipSync(readFileSync(job.spoolPath));
    const manifest = JSON.parse(strFromU8(entries['manifest.json']));
    expect(manifest.assets['font:brand-1:0']).toMatchObject({
      fileId: 'font:brand-1:0',
      kind: 'font',
      sourcePath: 'https://cdn.example.test/custom.ttf',
      sha256: manifest.assets['file-1'].sha256,
      mime: 'font/ttf',
    });
    expect(manifest.counts.assets).toBe(1);
    expect(adapter.readFileStream).toHaveBeenCalledTimes(3);
    expect(adapter.readFileStream).toHaveBeenLastCalledWith('https://cdn.example.test/custom.ttf?signature=secret');
  });

  it('creates a job with wrapped-key metadata and no plaintext passphrase', async () => {
    const { service, repository, job } = makeService();
    repository.createExportJob.mockImplementation(async (_org, _owner, ciphertext, keyWrap) => {
      Object.assign(job, { archiveKeyCiphertext: ciphertext, progress: { keyWrap } });
      return job;
    });

    const created = await service.createExport('org-1', 'owner-1', passphrase);

    expect(created.status).toBe('completed');
    expect(repository.createExportJob).toHaveBeenCalledWith(
      'org-1', 'owner-1', expect.any(String), expect.any(Object),
    );
    expect(JSON.stringify(job.progress)).not.toContain(passphrase);
  });

  it('rejects non-owners before creating a job', async () => {
    const { service, repository } = makeService();
    repository.isOwner.mockResolvedValue(false);
    await expect(service.createExport('org-1', 'owner-1', passphrase)).rejects.toThrow('Only an organization owner');
    expect(repository.createExportJob).not.toHaveBeenCalled();
  });

  it('tightens a pre-existing permissive spool directory before writing', async () => {
    const { service, job } = makeService();
    chmodSync(process.env.ORG_PORTABILITY_SPOOL_DIR!, 0o755);

    await service.processExport(job.id);

    expect(statSync(process.env.ORG_PORTABILITY_SPOOL_DIR!).mode & 0o777).toBe(0o700);
    expect(statSync(job.spoolPath).mode & 0o777).toBe(0o600);
  });

  it('discards its claim-scoped archive and records nothing when the claim was lost before completion', async () => {
    const { service, repository, job, audit } = makeService();
    repository.completeExportJob.mockResolvedValueOnce({ count: 0 });

    await service.processExport(job.id);

    const claimToken = repository.claimExportJob.mock.calls[0][1] as string;
    expect(repository.completeExportJob).toHaveBeenCalledWith(
      job.id,
      expect.objectContaining({
        spoolPath: path.join(process.env.ORG_PORTABILITY_SPOOL_DIR!, `${job.id}.${claimToken}.zip`),
      }),
      claimToken,
    );
    expect(existsSync(path.join(process.env.ORG_PORTABILITY_SPOOL_DIR!, `${job.id}.${claimToken}.zip`))).toBe(false);
    expect(repository.failExportJob).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'org.export.completed' }));
  });

  it('keeps the completed archive and job when the completion audit write fails', async () => {
    const { service, repository, job, audit } = makeService();
    audit.record.mockRejectedValueOnce(new Error('audit storage unavailable'));

    await service.processExport(job.id);

    expect(repository.completeExportJob).toHaveBeenCalledTimes(1);
    expect(repository.failExportJob).not.toHaveBeenCalled();
    expect(job.status).toBe('completed');
    expect(existsSync(job.spoolPath)).toBe(true);
  });

  it('keeps the completed archive when the completion update commits before its response is lost', async () => {
    const { service, repository, job } = makeService();
    repository.completeExportJob.mockImplementationOnce(async (_id: string, update: any, _claimToken: string) => {
      Object.assign(job, update, { status: 'completed', archiveKeyCiphertext: null, claimToken: null });
      throw new Error('connection lost after completion commit');
    });

    await service.processExport(job.id);

    expect(repository.failExportJob).not.toHaveBeenCalled();
    expect(job.status).toBe('completed');
    expect(existsSync(job.spoolPath)).toBe(true);
  });

  it('fails the step instead of acknowledging a claim held by a still-processing retry', async () => {
    const { service, repository, job, audit } = makeService();
    repository.claimExportJob.mockResolvedValueOnce({ count: 0 });

    await expect(service.processExport(job.id)).rejects.toThrow(`Organization export ${job.id} is still processing`);

    expect(repository.completeExportJob).not.toHaveBeenCalled();
    expect(repository.failExportJob).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('records a terminal failure for a processing row that lost its archive key', async () => {
    const { service, repository, job } = makeService();
    repository.claimExportJob.mockResolvedValueOnce({ count: 0 });
    job.archiveKeyCiphertext = null;

    await service.processExport(job.id);

    expect(repository.failExportJob).toHaveBeenCalledWith(
      job.id,
      'Organization export archive key is missing',
      'previous-claim',
    );
    expect(repository.completeExportJob).not.toHaveBeenCalled();
  });

  it('returns without rebuilding when the job already reached a terminal state', async () => {
    const { service, repository, job } = makeService();
    repository.claimExportJob.mockResolvedValueOnce({ count: 0 });
    job.status = 'completed';

    await expect(service.processExport(job.id)).resolves.toBeUndefined();

    expect(repository.completeExportJob).not.toHaveBeenCalled();
    expect(repository.failExportJob).not.toHaveBeenCalled();
  });

  it('does not purge archives that no expiry sweep has claimed', async () => {
    const { service, repository, job } = makeService();
    await service.processExport(job.id);

    await expect(service.purgeExpired()).resolves.toBe(0);

    expect(existsSync(job.spoolPath)).toBe(true);
    expect(repository.clearExpiredArchive).not.toHaveBeenCalled();
  });

  it('purges expired private archives and clears their pointers', async () => {
    const { service, repository, job } = makeService();
    await service.processExport(job.id);
    job.status = 'expired';
    repository.expiredArchives.mockResolvedValue([job]);

    await expect(service.purgeExpired()).resolves.toBe(1);

    expect(existsSync(job.spoolPath)).toBe(false);
    expect(repository.clearExpiredArchive).toHaveBeenCalledWith(job.id, job.spoolPath);
  });

  it('retries an expired archive after a failed deletion until it is actually removed', async () => {
    const { service, repository, job } = makeService();
    await service.processExport(job.id);
    job.status = 'expired';
    // rmSync without `recursive` fails on a directory, standing in for a transient
    // filesystem error (EACCES/EPERM/EIO) that leaves the archive behind.
    rmSync(job.spoolPath, { force: true });
    mkdirSync(job.spoolPath);
    writeFileSync(path.join(job.spoolPath, 'archive'), 'still here');
    repository.expiredArchives.mockResolvedValue([job]);

    await expect(service.purgeExpired()).rejects.toThrow('Failed to purge 1 expired organization archive');
    expect(existsSync(path.join(job.spoolPath, 'archive'))).toBe(true);
    expect(repository.recordExpiredArchiveFailure).toHaveBeenCalledWith(
      job.id,
      job.spoolPath,
      expect.stringContaining('ERR_FS_EISDIR'),
    );
    expect(repository.clearExpiredArchive).not.toHaveBeenCalled();

    rmSync(job.spoolPath, { recursive: true, force: true });
    writeFileSync(job.spoolPath, 'archive');

    await expect(service.purgeExpired()).resolves.toBe(1);

    expect(existsSync(job.spoolPath)).toBe(false);
    expect(repository.clearExpiredArchive).toHaveBeenCalledWith(job.id, job.spoolPath);
  });

  it('sweeps old unreferenced spool files but keeps referenced and fresh ones', async () => {
    const { service, repository, job } = makeService();
    await service.processExport(job.id);
    const spoolDir = process.env.ORG_PORTABILITY_SPOOL_DIR!;
    const orphan = path.join(spoolDir, 'orphaned-job.zip');
    const fresh = path.join(spoolDir, 'fresh-orphan.zip');
    writeFileSync(orphan, 'orphan', { mode: 0o600 });
    writeFileSync(fresh, 'fresh', { mode: 0o600 });
    const stale = new Date(
      Date.now() - (ORG_PORTABILITY_JOB_TTL_HOURS + 1) * 3_600_000,
    );
    utimesSync(orphan, stale, stale);
    utimesSync(job.spoolPath, stale, stale);
    repository.spoolPaths.mockResolvedValue([{ spoolPath: job.spoolPath }]);

    await expect(service.purgeExpired()).resolves.toBe(0);

    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(job.spoolPath)).toBe(true);
    expect(existsSync(fresh)).toBe(true);
  });

  it('cleans up a large expired-archive backlog in cursor-paged batches', async () => {
    const { service, repository } = makeService();
    const firstPage = Array.from({ length: ORG_PORTABILITY_BATCH_SIZE }, (_, index) => ({
      id: `job-${String(index).padStart(4, '0')}`,
      spoolPath: `/spool/${index}.zip`,
    }));
    const last = { id: 'job-last', spoolPath: '/spool/last.zip' };
    repository.expiredArchives.mockImplementation(async (cursor?: string) => (
      cursor ? [last] : firstPage
    ));

    await expect(service.purgeExpired()).resolves.toBe(ORG_PORTABILITY_BATCH_SIZE + 1);

    expect(repository.expiredArchives).toHaveBeenNthCalledWith(1, undefined);
    expect(repository.expiredArchives).toHaveBeenNthCalledWith(
      2,
      firstPage[firstPage.length - 1].id,
    );
    expect(repository.clearExpiredArchive).toHaveBeenCalledTimes(ORG_PORTABILITY_BATCH_SIZE + 1);
  });

  it('removes partial output and records a sanitized failure', async () => {
    const { service, repository, adapter, job } = makeService();
    adapter.readFileStream.mockRejectedValue(new Error('Cannot read https://cdn.example.test/asset?signature=secret'));
    await service.processExport(job.id);

    const claimToken = repository.claimExportJob.mock.calls[0][1] as string;
    expect(repository.failExportJob).toHaveBeenCalledWith(
      job.id,
      expect.not.stringContaining('signature=secret'),
      claimToken,
    );
    expect(repository.completeExportJob).not.toHaveBeenCalled();
    expect(existsSync(path.join(process.env.ORG_PORTABILITY_SPOOL_DIR!, `${job.id}.${claimToken}.zip`))).toBe(false);
  });

  it('marks missing source objects and completes the remaining archive', async () => {
    const { service, repository, adapter, job } = makeService();
    adapter.readFileStream
      .mockResolvedValueOnce(Readable.from([Buffer.from('hello world')]))
      .mockRejectedValueOnce(Object.assign(new Error('No such file'), { code: 'ENOENT' }));

    await service.processExport(job.id);

    expect(repository.failExportJob).not.toHaveBeenCalled();
    expect(repository.completeExportJob).toHaveBeenCalled();
    const entries = unzipSync(readFileSync(job.spoolPath));
    const manifest = JSON.parse(strFromU8(entries['manifest.json']));
    expect(manifest.counts).toMatchObject({ assets: 1, missingAssets: 1 });
    expect(manifest.assets['file-2']).toMatchObject({
      fileId: 'file-2',
      sha256: '',
      size: '11',
      missing: true,
    });
    expect(Object.keys(entries).filter((name) => name.startsWith('assets/'))).toHaveLength(1);
  });

  it('caps archive overrides below the non-ZIP64 boundary', () => {
    const previous = process.env.ORG_PORTABILITY_MAX_ARCHIVE_BYTES;
    try {
      process.env.ORG_PORTABILITY_MAX_ARCHIVE_BYTES = String(ORG_PORTABILITY_MAX_ARCHIVE_BYTES + 1n);
      expect(orgPortabilityMaxArchiveBytes()).toBe(ORG_PORTABILITY_MAX_ARCHIVE_BYTES);
      process.env.ORG_PORTABILITY_MAX_ARCHIVE_BYTES = '1024';
      expect(orgPortabilityMaxArchiveBytes()).toBe(1024n);
    } finally {
      if (previous === undefined) delete process.env.ORG_PORTABILITY_MAX_ARCHIVE_BYTES;
      else process.env.ORG_PORTABILITY_MAX_ARCHIVE_BYTES = previous;
    }
  });

  it('lists only export jobs on the organization export surface', async () => {
    const { service, repository, job } = makeService();
    repository.listOwnedJobs.mockResolvedValueOnce([
      job,
      { ...job, id: 'import-1', kind: 'import', status: 'completed', spoolPath: null },
    ]);

    const jobs = await service.listJobs('org-1', 'owner-1');

    expect(jobs.map((listed: any) => listed.id)).toEqual(['job-1']);
  });
});

describe('OrgPortabilityService interrupted export recovery', () => {
  it('re-dispatches stale processing exports with claim-deterministic event ids', async () => {
    const { service, repository, job } = makeService();
    inngestMock.enabled = true;
    repository.staleExportJobs.mockResolvedValue([job]);

    await expect(service.recoverInterruptedExports()).resolves.toBe(1);

    const staleBefore = repository.staleExportJobs.mock.calls[0][0] as Date;
    expect(staleBefore.getTime()).toBeLessThanOrEqual(Date.now() - 3_600_000);
    expect(staleBefore.getTime()).toBeGreaterThan(Date.now() - 3_601_000);
    expect(inngestMock.send).toHaveBeenCalledWith([{
      name: 'org/portability.export',
      data: { jobId: job.id },
      id: `org-portability-export-recovery-job-1-${job.updatedAt.getTime()}`,
    }]);
  });

  it('reuses the same event id when an unchanged recovery step is retried', async () => {
    const { service, repository, job } = makeService();
    inngestMock.enabled = true;
    repository.staleExportJobs.mockResolvedValue([job]);

    await expect(service.recoverInterruptedExports()).resolves.toBe(1);
    await expect(service.recoverInterruptedExports()).resolves.toBe(1);

    expect(inngestMock.send).toHaveBeenCalledTimes(2);
    const first = inngestMock.send.mock.calls[0][0];
    const second = inngestMock.send.mock.calls[1][0];
    expect(first).toEqual([{
      name: 'org/portability.export',
      data: { jobId: job.id },
      id: `org-portability-export-recovery-job-1-${job.updatedAt.getTime()}`,
    }]);
    expect(second).toEqual(first);
  });

  it('uses a fresh event id after the claim updatedAt changes', async () => {
    const { service, repository, job } = makeService();
    inngestMock.enabled = true;
    repository.staleExportJobs.mockResolvedValueOnce([job]);

    await expect(service.recoverInterruptedExports()).resolves.toBe(1);

    const reclaimed = { ...job, updatedAt: new Date(job.updatedAt.getTime() + 60_000) };
    repository.staleExportJobs.mockResolvedValueOnce([reclaimed]);

    await expect(service.recoverInterruptedExports()).resolves.toBe(1);

    const first = inngestMock.send.mock.calls[0][0][0].id;
    const second = inngestMock.send.mock.calls[1][0][0].id;
    expect(second).not.toBe(first);
  });

  it('does not dispatch while Inngest is disabled', async () => {
    const { service, repository, job } = makeService();
    repository.staleExportJobs.mockResolvedValue([job]);

    await expect(service.recoverInterruptedExports()).resolves.toBe(0);

    expect(inngestMock.send).not.toHaveBeenCalled();
  });

  it('fails a stale export past its 24-hour window instead of re-dispatching it forever', async () => {
    const { service, repository, job } = makeService();
    inngestMock.enabled = true;
    const live = { ...job, id: 'job-live', expiresAt: new Date(Date.now() + 3_600_000) };
    const exhausted = { ...job, id: 'job-exhausted', expiresAt: new Date(Date.now() - 60_000) };
    repository.staleExportJobs.mockResolvedValue([exhausted, live]);

    await expect(service.recoverInterruptedExports()).resolves.toBe(1);

    expect(repository.failExportJob).toHaveBeenCalledTimes(1);
    expect(repository.failExportJob).toHaveBeenCalledWith(
      'job-exhausted',
      'Organization export was interrupted and could not be completed. Start a new export.',
      'previous-claim',
    );
    expect(inngestMock.send).toHaveBeenCalledWith([{
      name: 'org/portability.export',
      data: { jobId: 'job-live' },
      id: `org-portability-export-recovery-job-live-${live.updatedAt.getTime()}`,
    }]);
  });

  it('re-dispatches a large stale-export backlog in cursor-paged batches', async () => {
    const { service, repository, job } = makeService();
    inngestMock.enabled = true;
    const firstPage = Array.from({ length: ORG_PORTABILITY_BATCH_SIZE }, (_, index) => ({
      ...job,
      id: `job-${String(index).padStart(4, '0')}`,
    }));
    const last = { ...job, id: 'job-last' };
    repository.staleExportJobs.mockImplementation(async (_staleBefore: Date, cursor?: string) => (
      cursor ? [last] : firstPage
    ));

    await expect(service.recoverInterruptedExports()).resolves.toBe(ORG_PORTABILITY_BATCH_SIZE + 1);

    expect(repository.staleExportJobs).toHaveBeenNthCalledWith(
      2,
      expect.any(Date),
      firstPage[firstPage.length - 1].id,
    );
    expect(inngestMock.send).toHaveBeenCalledTimes(2);
    expect(inngestMock.send.mock.calls[0][0]).toHaveLength(ORG_PORTABILITY_BATCH_SIZE);
    expect(inngestMock.send.mock.calls[1][0]).toEqual([{
      name: 'org/portability.export',
      data: { jobId: 'job-last' },
      id: expect.stringMatching(/^org-portability-export-recovery-job-last-/),
    }]);
  });

  it('does nothing when no export claim is stale', async () => {
    const { service } = makeService();
    inngestMock.enabled = true;

    await expect(service.recoverInterruptedExports()).resolves.toBe(0);

    expect(inngestMock.send).not.toHaveBeenCalled();
  });
});
