import { describe, expect, it, vi } from 'vitest';

vi.mock('./org-import-archive', async (importOriginal) => ({
  ...(await importOriginal()),
  readOrgDomainRows: vi.fn(async () => []),
}));

import { OrgImportService } from './org-import.service';

const makeService = (owner: any) => {
  const repository = {
    systemRoles: vi.fn(async () => []),
    permissions: vi.fn(async () => []),
    organizationOwner: vi.fn(async () => owner),
    defaultLocalProvider: vi.fn(async () => null),
  };
  return {
    service: new OrgImportService(
      {} as any,
      repository as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    ),
    repository,
  };
};

const extraction = { manifest: { schema: 'postmill.org-export.v1.1', assets: {} } } as any;

describe('OrgImportService destination ownership', () => {
  it('maps imported authorship to the destination owner when an admin runs the import', async () => {
    const { service, repository } = makeService({
      userId: 'destination-owner',
      user: { email: 'Owner@Example.com' },
    });

    const maps = await (service as any)._initialMaps({} as any, 'org-1', extraction, {});

    expect(repository.organizationOwner).toHaveBeenCalledWith({}, 'org-1');
    expect(maps).toMatchObject({
      ownerId: 'destination-owner',
      ownerEmail: 'owner@example.com',
    });
  });

  it('refuses to import when the destination organization has no owner', async () => {
    const { service } = makeService(null);

    await expect((service as any)._initialMaps({} as any, 'org-1', extraction, {}))
      .rejects.toThrow('Destination organization owner not found.');
  });
});
