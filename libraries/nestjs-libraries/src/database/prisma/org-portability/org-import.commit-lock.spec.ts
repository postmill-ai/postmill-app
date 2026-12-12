import { BadRequestException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { OrgImportService } from './org-import.service';
import { orgPortabilityTablesWithoutOrganizationForeignKey } from './org-portability.domains';

const makeService = () => {
  const repository = {
    lockDestination: vi.fn(),
    lockImporterMembership: vi.fn(),
  };
  const service = new OrgImportService(
    {} as any,
    repository as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
  return { service, repository };
};

const updatedAt = new Date('2026-12-12T00:00:00.000Z');
const unchangedDestination = {
  organization: { setupCompletedAt: null, updatedAt },
  nonEmptyDomains: [],
};

describe('OrgImportService._assertDestinationAtCommit', () => {
  it('rejects an importer whose owner/admin membership was removed during staging', async () => {
    const { service, repository } = makeService();
    const tx = {} as any;
    repository.lockDestination.mockResolvedValue(unchangedDestination);
    repository.lockImporterMembership.mockResolvedValue(false);

    await expect(
      (service as any)._assertDestinationAtCommit(tx, 'org-1', 'user-1', updatedAt),
    ).rejects.toThrow(BadRequestException);
    await expect(
      (service as any)._assertDestinationAtCommit(tx, 'org-1', 'user-1', updatedAt),
    ).rejects.toThrow('Only an organization owner or admin can import an organization.');
    expect(repository.lockImporterMembership).toHaveBeenCalledWith(tx, 'org-1', 'user-1');
  });

  it('accepts an unchanged destination and a current owner/admin membership', async () => {
    const { service, repository } = makeService();
    const tx = {} as any;
    repository.lockDestination.mockResolvedValue(unchangedDestination);
    repository.lockImporterMembership.mockResolvedValue(true);

    await expect(
      (service as any)._assertDestinationAtCommit(tx, 'org-1', 'user-1', updatedAt),
    ).resolves.toBeUndefined();
    expect(repository.lockDestination).toHaveBeenCalledWith(tx, 'org-1');
    expect(repository.lockImporterMembership).toHaveBeenCalledWith(tx, 'org-1', 'user-1');
  });
});

describe('orgPortabilityTablesWithoutOrganizationForeignKey', () => {
  it('locks only tables whose rows can exist without a required parent', () => {
    const tables = orgPortabilityTablesWithoutOrganizationForeignKey();

    expect(tables).toEqual(expect.arrayContaining(['AnalyticsAlertRule', 'AnalyticsShare']));
    for (const parented of [
      'AnalyticsSnapshot',
      'PostAnalyticsSnapshot',
      'AnalyticsAnomaly',
      'WatchedAccountMetric',
      'CampaignNote',
      'CampaignNoteReaction',
      'CampaignItem',
    ]) {
      expect(tables).not.toContain(parented);
    }
  });
});
