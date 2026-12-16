import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CommsLinkRepository } from './comms-link.repository';

const makePrisma = () => ({
  commsUserLink: {
    findFirst: vi.fn().mockResolvedValue(null),
  },
});

describe('CommsLinkRepository', () => {
  let prisma: ReturnType<typeof makePrisma>;
  let repository: CommsLinkRepository;

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = makePrisma();
    repository = new CommsLinkRepository(prisma as any);
  });

  describe('hasCategoryOptInForOrg', () => {
    it('returns true when a deliverable linked row has the category enabled', async () => {
      prisma.commsUserLink.findFirst.mockResolvedValue({ id: 'link-1' });

      await expect(
        repository.hasCategoryOptInForOrg('org-1', 'agent')
      ).resolves.toBe(true);
    });

    it('returns false when no deliverable linked row matches', async () => {
      await expect(
        repository.hasCategoryOptInForOrg('org-1', 'agent')
      ).resolves.toBe(false);
    });

    it('only counts linked, enabled-config rows for active members of the org', async () => {
      await repository.hasCategoryOptInForOrg('org-1', 'agent');

      expect(prisma.commsUserLink.findFirst).toHaveBeenCalledWith({
        where: {
          organizationId: 'org-1',
          status: 'linked',
          externalUserId: { not: null },
          config: { enabled: true },
          user: {
            activated: true,
            organizations: {
              some: {
                organizationId: 'org-1',
                disabled: false,
              },
            },
          },
          categories: { path: ['agent'], equals: true },
        },
        select: { id: true },
      });
    });
  });
});
