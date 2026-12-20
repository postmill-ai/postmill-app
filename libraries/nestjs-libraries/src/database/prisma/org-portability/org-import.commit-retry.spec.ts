import { describe, expect, it, vi } from 'vitest';

vi.mock('@postmill-ai/nestjs-libraries/inngest/inngest.client', () => ({
  inngest: { send: vi.fn(async () => undefined) },
  isInngestEnabled: () => true,
}));

import { OrgImportService } from './org-import.service';

const makeService = (status: string) => {
  const portability = {
    isOwnerOrAdmin: vi.fn(async () => true),
    getOwnedJob: vi.fn(async () => ({
      id: 'job-1',
      kind: 'import',
      organizationId: 'org-1',
      ownerId: 'user-1',
      status,
      progress: { keyWrap: 'secret', stagedAssets: ['/tmp/staged'], invitations: { sent: 1, skipped: [] } },
      archiveSha256: 'abc',
      expiresAt: null,
      error: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    })),
  };
  const repository = {
    destination: vi.fn(async () => ({
      organization: { setupCompletedAt: new Date(), updatedAt: new Date() },
      nonEmptyDomains: [],
      usedBytes: 0,
    })),
  };
  const service = new OrgImportService(
    portability as any,
    repository as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
  return { service, repository };
};

describe('OrgImportService.commitImport idempotent retry', () => {
  for (const status of ['pending', 'processing', 'completed']) {
    it(`returns the existing ${status} job after the destination is no longer empty`, async () => {
      const { service } = makeService(status);

      await expect(service.commitImport('org-1', 'user-1', 'job-1', 'passphrase'))
        .resolves.toMatchObject({ id: 'job-1', status });
    });
  }

  it('still rejects a ready job when the destination is no longer eligible', async () => {
    const { service, repository } = makeService('ready');

    await expect(service.commitImport('org-1', 'user-1', 'job-1', 'passphrase'))
      .rejects.toThrow('Import is available only while organization setup is incomplete.');
    expect(repository.destination).toHaveBeenCalledWith('org-1');
  });
});
