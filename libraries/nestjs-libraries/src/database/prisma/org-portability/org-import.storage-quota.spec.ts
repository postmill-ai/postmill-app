import { HttpException } from '@nestjs/common';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { OrgImportService, orgArchiveAssetBytes } from './org-import.service';

const root = mkdtempSync(path.join(tmpdir(), 'org-import-quota-'));

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const fileDomain = path.join(root, 'File.ndjson');
writeFileSync(
  fileDomain,
  [
    { id: 'file-a', organizationId: 'org-1', path: '/a.png' },
    { id: 'file-b', organizationId: 'org-1', path: '/b.png' },
  ].map((row) => JSON.stringify(row)).join('\n') + '\n',
);

const writeAsset = (name: string, body: string) => {
  const filePath = path.join(root, name);
  writeFileSync(filePath, body, { mode: 0o600 });
  return filePath;
};

const manifest = {
  assets: {
    'file-a': { fileId: 'file-a', sha256: 'a'.repeat(64), size: '6', mime: 'image/png', kind: 'file' },
    'file-b': { fileId: 'file-b', sha256: 'a'.repeat(64), size: '6', mime: 'image/png', kind: 'file' },
    'file-missing': { fileId: 'file-missing', sha256: '', size: '99', mime: 'image/png', kind: 'file', missing: true },
    'font-a': { fileId: 'font-a', sha256: 'b'.repeat(64), size: '4', mime: 'font/ttf', kind: 'font', sourcePath: '/font.ttf' },
  },
};

const makeService = (
  withHostedStorageQuota: any,
  assertHostedStorageQuotaInTransaction?: any,
) => {
  const adapter = {
    writeFileStream: vi.fn(async (sourcePath: string) => `${sourcePath}.staged`),
    removeFile: vi.fn(async () => undefined),
  };
  const repository = { updateProgress: vi.fn(async () => undefined) };
  const service = new OrgImportService(
    {} as any,
    repository as any,
    {
      withHostedStorageQuota,
      assertHostedStorageQuotaInTransaction,
      getLocalAdapterForOrg: async () => adapter,
    } as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
  return { service, adapter, repository };
};

describe('OrgImportService hosted storage quota', () => {
  it('counts every non-missing File and font byte in the archive', () => {
    expect(orgArchiveAssetBytes(manifest as any)).toBe(16);
  });

  it('fails with 402 before writing when the archive exceeds the effective cap', async () => {
    const withHostedStorageQuota = vi.fn(async (_org: string, bytes: number, _write: () => Promise<void>) => {
      if (bytes > 10) {
        throw new HttpException(
          'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.',
          402,
        );
      }
    });
    const { service, adapter } = makeService(withHostedStorageQuota);
    const extraction = {
      domainPaths: { File: fileDomain },
      manifest,
      assetPaths: { ['a'.repeat(64)]: writeAsset('a', 'aaaaaa'), ['b'.repeat(64)]: writeAsset('b', 'bbbb') },
    };

    let error: unknown;
    try {
      await (service as any)._stageAssets('job-1', extraction, 'org-1', [], {});
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(402);
    expect((error as HttpException).message).toBe(
      'This organization import needs 16 B of storage, which exceeds the hosted storage limit. Buy a storage add-on or upgrade your plan, then start the import again.',
    );
    expect(withHostedStorageQuota).toHaveBeenCalledWith('org-1', 16, expect.any(Function));
    expect(adapter.writeFileStream).not.toHaveBeenCalled();
  });

  it('leaves non-quota failures unchanged', async () => {
    const withHostedStorageQuota = vi.fn(async () => {
      throw new Error('quota lock unavailable');
    });
    const { service, adapter } = makeService(withHostedStorageQuota);
    const extraction = {
      domainPaths: { File: fileDomain },
      manifest,
      assetPaths: { ['a'.repeat(64)]: writeAsset('a', 'aaaaaa'), ['b'.repeat(64)]: writeAsset('b', 'bbbb') },
    };

    await expect(
      (service as any)._stageAssets('job-1', extraction, 'org-1', [], {}),
    ).rejects.toThrow('quota lock unavailable');
    expect(adapter.writeFileStream).not.toHaveBeenCalled();
  });

  it('rechecks under the transaction lock instead of using the pre-staging check', async () => {
    const withHostedStorageQuota = vi.fn(async (_org: string, _bytes: number, write: () => Promise<void>) => write());
    const assertHostedStorageQuotaInTransaction = vi.fn(async () => {
      throw new HttpException(
        'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.',
        402,
      );
    });
    const { service } = makeService(withHostedStorageQuota, assertHostedStorageQuotaInTransaction);
    const tx = { marker: 'tx' } as any;

    let error: unknown;
    try {
      await (service as any)._assertArchiveWithinQuota('org-1', manifest, tx);
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(402);
    expect((error as HttpException).message).toBe(
      'This organization import needs 16 B of storage, which exceeds the hosted storage limit. Buy a storage add-on or upgrade your plan, then start the import again.',
    );
    expect(assertHostedStorageQuotaInTransaction).toHaveBeenCalledWith(tx, 'org-1', 16);
    expect(withHostedStorageQuota).not.toHaveBeenCalled();
  });

  it('accepts the commit-time recheck when usage plus incoming bytes fit', async () => {
    const withHostedStorageQuota = vi.fn(async (_org: string, _bytes: number, write: () => Promise<void>) => write());
    const assertHostedStorageQuotaInTransaction = vi.fn(async () => undefined);
    const { service } = makeService(withHostedStorageQuota, assertHostedStorageQuotaInTransaction);
    const tx = { marker: 'tx' } as any;

    await expect(
      (service as any)._assertArchiveWithinQuota('org-1', manifest, tx),
    ).resolves.toBeUndefined();
    expect(assertHostedStorageQuotaInTransaction).toHaveBeenCalledWith(tx, 'org-1', 16);
  });

  it('counts duplicate content per archive entry when the archive is within the cap', async () => {
    const withHostedStorageQuota = vi.fn(async (_org: string, _bytes: number, write: () => Promise<void>) => write());
    const { service, adapter, repository } = makeService(withHostedStorageQuota);
    const extraction = {
      domainPaths: { File: fileDomain },
      manifest,
      assetPaths: { ['a'.repeat(64)]: writeAsset('a', 'aaaaaa'), ['b'.repeat(64)]: writeAsset('b', 'bbbb') },
    };

    const stages = await (service as any)._stageAssets('job-1', extraction, 'org-1', [], {});

    expect(withHostedStorageQuota).toHaveBeenCalledWith('org-1', 16, expect.any(Function));
    expect(adapter.writeFileStream).toHaveBeenCalledTimes(2);
    expect(stages['file-a']).toEqual(stages['file-b']);
    expect(repository.updateProgress).toHaveBeenCalledTimes(2);
  });
});
