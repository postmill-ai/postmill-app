import { inject } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { WatchlistRepository } from './watchlist.repository';
import { WatchlistService } from './watchlist.service';

describe('WatchlistRepository (integration)', () => {
  it('creates and restores an account by organization/provider/handle without duplicate rows', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new WatchlistRepository(prisma as unknown as PrismaService);
    const service = new WatchlistService(repository, {
      getSocialProviderName: () => 'X',
    } as any);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `watchlist-org-${suffix}`;
    const otherOrganizationId = `watchlist-other-org-${suffix}`;

    try {
      await prisma.organization.createMany({
        data: [
          { id: organizationId, name: 'Watchlist test org' },
          { id: otherOrganizationId, name: 'Other watchlist test org' },
        ],
      });

      const created = await service.add({
        organizationId,
        provider: 'x',
        handle: 'rival',
        displayName: 'Rival',
      });
      expect(created.enabled).toBe(true);
      expect(created.deletedAt).toBeNull();

      await service.remove(created.id, organizationId);
      expect(await repository.findByOrg(organizationId)).toHaveLength(0);

      const restored = await service.add({
        organizationId,
        provider: 'x',
        handle: 'rival',
        displayName: 'Restored rival',
      });
      expect(restored.id).toBe(created.id);
      expect(restored.enabled).toBe(true);
      expect(restored.deletedAt).toBeNull();
      expect(restored.lastError).toBeNull();
      expect(restored.displayName).toBe('Restored rival');
      expect(await repository.findByOrg(organizationId)).toHaveLength(1);
      expect(await prisma.watchedAccount.count({ where: { organizationId } })).toBe(1);

      await service.update(restored.id, organizationId, { enabled: false, displayName: 'Keep me' });
      const duplicate = await service.add({ organizationId, provider: 'x', handle: 'rival' });
      expect(duplicate.id).toBe(restored.id);
      expect(duplicate.enabled).toBe(false);
      expect(duplicate.displayName).toBe('Keep me');
      expect(await prisma.watchedAccount.count({ where: { organizationId } })).toBe(1);

      const other = await service.add({
        organizationId: otherOrganizationId,
        provider: 'x',
        handle: 'rival',
      });
      expect(other.id).not.toBe(created.id);
      expect(other.organizationId).toBe(otherOrganizationId);
    } finally {
      await prisma.organization.deleteMany({
        where: { id: { in: [organizationId, otherOrganizationId] } },
      });
      await prisma.$disconnect();
    }
  });
});
