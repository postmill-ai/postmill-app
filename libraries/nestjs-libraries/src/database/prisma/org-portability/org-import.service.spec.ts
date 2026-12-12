import { BadRequestException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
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
  );

const makeMaps = () => ({
  organizationId: 'org-destination',
  defaultLocalProviderId: null,
  ids: {
    Post: new Map<string, string | null>([['post-source', 'post-destination']]),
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
});
