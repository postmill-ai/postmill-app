import { BadRequestException } from '@nestjs/common';
import { createHash } from 'crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { ORG_EXPORT_SCHEMA } from './org-portability.types';
import { OrgImportService } from './org-import.service';

const makeService = () =>
  new OrgImportService(
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );

const makeMaps = () => ({
  organizationId: 'org-destination',
  defaultLocalProviderId: null,
  ids: {
    Post: new Map<string, string | null>([['post-source', 'post-destination']]),
    Notifications: new Map<string, string | null>([['notification-source', 'notification-destination']]),
    File: new Map<string, string | null>(),
    StorageProviderConfig: new Map<string, string | null>(),
  },
  roles: new Map(),
  systemRoles: new Map(),
  permissions: new Map(),
  users: new Map(),
  files: new Map(),
  paths: new Map(),
  strictFontMapping: false,
  videoFileIds: [],
  ownerId: 'owner-destination',
  ownerEmail: 'owner@example.test',
});

describe('OrgImportService._mapRow enum columns', () => {
  it('copies enum values from the archive instead of falling back to the column defaults', () => {
    const row = (makeService() as any)._mapRow(
      'Post',
      {
        id: 'post-source',
        organizationId: 'org-source',
        state: 'PUBLISHED',
        creationMethod: 'IMPORT',
      },
      makeMaps(),
      new Map(),
    );

    expect(row).toMatchObject({ state: 'PUBLISHED', creationMethod: 'IMPORT' });
  });

  it('rejects an enum value the running schema does not know', () => {
    const mapRow = () => (makeService() as any)._mapRow(
      'Post',
      { id: 'post-source', organizationId: 'org-source', state: 'ARCHIVED' },
      makeMaps(),
      new Map(),
    );

    expect(mapRow).toThrow(BadRequestException);
    expect(mapRow).toThrow(/Post\.state/);
    expect(mapRow).toThrow(/"ARCHIVED"/);
  });
});

describe('OrgImportService._initialMaps File inventory', () => {
  it('skips File rows that an older archive left out of the asset manifest', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'org-import-files-'));
    try {
      const fileDomain = path.join(directory, 'File.ndjson');
      writeFileSync(fileDomain, `${JSON.stringify({
        id: 'trashed-file',
        organizationId: 'org-source',
        path: '/source/trashed.png',
      })}\n`);
      const repository = {
        systemRoles: async () => [],
        permissions: async () => [],
        organizationOwner: async () => ({
          userId: 'owner-destination',
          user: { email: 'owner@example.test' },
        }),
        defaultLocalProvider: async () => null,
      };
      const service = new OrgImportService(
        {} as any,
        repository as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
      );

      const maps = await (service as any)._initialMaps(
        {} as any,
        'org-destination',
        {
          domainPaths: { File: fileDomain },
          manifest: { schema: ORG_EXPORT_SCHEMA, assets: {} },
        },
        {},
      );

      expect(maps.ids.File.get('trashed-file')).toBeNull();
      expect(maps.files.size).toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('OrgImportService._stageAssets File inventory', () => {
  it('stages only file assets that have an archived File row', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'org-import-assets-'));
    try {
      const fileDomain = path.join(directory, 'File.ndjson');
      writeFileSync(fileDomain, `${JSON.stringify({
        id: 'file-valid',
        organizationId: 'org-source',
        path: '/source/valid.png',
      })}\n`);
      const validPath = path.join(directory, 'valid.bin');
      const orphanPath = path.join(directory, 'orphan.bin');
      const fontPath = path.join(directory, 'font.ttf');
      const validBytes = 'valid file bytes';
      const orphanBytes = 'asset bytes with no File row';
      const fontBytes = 'font bytes';
      writeFileSync(validPath, validBytes);
      writeFileSync(orphanPath, orphanBytes);
      writeFileSync(fontPath, fontBytes);
      const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
      const asset = (fileId: string, sourcePath: string, extra: Record<string, unknown> = {}) => ({
        fileId,
        sha256: sha256(readFileSync(sourcePath)),
        size: String(statSync(sourcePath).size),
        mime: 'application/octet-stream',
        ...extra,
      });

      const written: string[] = [];
      const adapter = {
        writeFileStream: async (sourcePath: string) => {
          written.push(sourcePath);
          return `${sourcePath}.staged`;
        },
      };
      const repository = { updateProgress: vi.fn(async () => undefined) };
      const service = new OrgImportService(
        {} as any,
        repository as any,
        {
          getLocalAdapterForOrg: async () => adapter,
          withHostedStorageQuota: async (_org: string, _bytes: number, write: () => Promise<void>) => write(),
        } as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
      );

      const stages = await (service as any)._stageAssets(
        'job-1',
        {
          domainPaths: { File: fileDomain },
          manifest: {
            schema: ORG_EXPORT_SCHEMA,
            assets: {
              'file-valid': asset('file-valid', validPath, { kind: 'file' }),
              'orphan-asset': asset('orphan-asset', orphanPath, { kind: 'file' }),
              'font:brand-1:0': asset('font:brand-1:0', fontPath, {
                kind: 'font',
                sourcePath: 'https://cdn.example.test/brand.ttf',
              }),
            },
          },
          assetPaths: {
            [sha256(Buffer.from(validBytes))]: validPath,
            [sha256(Buffer.from(orphanBytes))]: orphanPath,
            [sha256(Buffer.from(fontBytes))]: fontPath,
          },
        },
        'org-destination',
        [],
        {},
      );

      expect(Object.keys(stages).sort()).toEqual(['file-valid', 'font:brand-1:0']);
      expect(stages['orphan-asset']).toBeUndefined();
      expect(written).toEqual([validPath, fontPath]);
      expect(repository.updateProgress).toHaveBeenCalledTimes(2);
      expect(repository.updateProgress).toHaveBeenLastCalledWith('job-1', {
        stagedAssets: [`${validPath}.staged`, `${fontPath}.staged`],
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
describe('OrgImportService._mapRow File provenance', () => {
  it('drops the archived backend because imported assets are staged on the platform base', () => {
    const maps = makeMaps();
    maps.ids.File.set('file-source', 'file-destination');
    maps.ids.StorageProviderConfig.set('archived-s3-config', 'imported-s3-config');

    const row = (makeService() as any)._mapRow(
      'File',
      {
        id: 'file-source',
        organizationId: 'org-source',
        path: 'https://cdn.archived.example.com/key.png',
        storageProviderId: 'archived-s3-config',
      },
      maps,
      new Map(),
    );

    expect(row).toMatchObject({ id: 'file-destination' });
    expect(row.storageProviderId).toBeNull();
  });

  it('clears a retained original TIFF path because the archive does not carry those bytes', () => {
    const maps = makeMaps();
    maps.ids.File.set('file-source', 'file-destination');

    const row = (makeService() as any)._mapRow(
      'File',
      {
        id: 'file-source',
        organizationId: 'org-source',
        path: 'https://source.example.com/scan.png',
        metadata: {
          mimeType: 'image/png',
          width: 640,
          originalTiffPath: 'https://source.example.com/scan.tif',
        },
      },
      maps,
      new Map(),
    );

    expect(row.metadata).toEqual({ mimeType: 'image/png', width: 640 });
    expect(row.metadata).not.toHaveProperty('originalTiffPath');
  });

  it('clears a source generatedPosterUrl because the archive does not carry the poster bytes', () => {
    const maps = makeMaps();
    maps.ids.File.set('file-source', 'file-destination');

    const row = (makeService() as any)._mapRow(
      'File',
      {
        id: 'file-source',
        organizationId: 'org-source',
        path: 'https://source.example.com/clip.mp4',
        metadata: {
          mime: 'video/mp4',
          generatedPosterUrl: 'https://source.example.com/poster.jpg',
        },
      },
      maps,
      new Map(),
    );

    expect(row.metadata).toEqual({ mime: 'video/mp4' });
    expect(row.metadata).not.toHaveProperty('generatedPosterUrl');
  });
});

describe('OrgImportService._mapRow notification targeting', () => {
  const mapNotification = (targetUserId?: string | null) => {
    const maps = makeMaps();
    maps.users.set('member-source', 'owner-destination');
    return (makeService() as any)._mapRow(
      'Notifications',
      {
        id: 'notification-source',
        organizationId: 'org-source',
        content: 'Targeted notice',
        ...(targetUserId !== undefined ? { targetUserId } : {}),
      },
      maps,
      new Map(),
    );
  };

  it('remaps a targeted imported notification to the destination owner', () => {
    expect(mapNotification('member-source').targetUserId).toBe('owner-destination');
  });

  it('falls back to the destination owner when the archived target user is not a member', () => {
    expect(mapNotification('removed-source-user').targetUserId).toBe('owner-destination');
  });

  it('keeps org-wide imported notifications untargeted', () => {
    expect(mapNotification(null).targetUserId).toBeNull();
  });
});
