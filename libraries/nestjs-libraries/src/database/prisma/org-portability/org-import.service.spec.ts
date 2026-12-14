import { BadRequestException } from '@nestjs/common';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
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
  ids: { Post: new Map([['post-source', 'post-destination']]) },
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
