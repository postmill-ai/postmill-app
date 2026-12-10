import { describe, expect, it, vi } from 'vitest';
import { CampaignsRepository } from './campaigns.repository';

function makeRepository() {
  const update = vi.fn();
  const repository = new CampaignsRepository({
    campaign: { update },
  } as any);
  return { repository, update };
}

describe('CampaignsRepository', () => {
  describe('update', () => {
    it('only updates a non-deleted campaign scoped to the organization', async () => {
      const { repository, update } = makeRepository();
      const row = { id: 'c1', archived: true };
      update.mockResolvedValue(row);

      const result = await repository.update('c1', 'org1', { archived: true });

      expect(result).toBe(row);
      expect(update).toHaveBeenCalledWith({
        where: { id: 'c1', organizationId: 'org1', deletedAt: null },
        data: { archived: true },
      });
    });

    it('returns null when the campaign is soft-deleted or belongs to another org', async () => {
      const { repository, update } = makeRepository();
      update.mockRejectedValue(
        Object.assign(new Error('Record to update not found'), { code: 'P2025' })
      );

      await expect(
        repository.update('c1', 'org1', { archived: true })
      ).resolves.toBeNull();
    });

    it('rethrows unrelated Prisma errors', async () => {
      const { repository, update } = makeRepository();
      const error = Object.assign(new Error('unique constraint'), {
        code: 'P2002',
      });
      update.mockRejectedValue(error);

      await expect(
        repository.update('c1', 'org1', { shareToken: 'duplicate' })
      ).rejects.toBe(error);
    });
  });
});
