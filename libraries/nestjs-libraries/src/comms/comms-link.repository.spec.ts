import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CommsLinkRepository } from './comms-link.repository';

describe('CommsLinkRepository', () => {
  let repository: CommsLinkRepository;
  let prisma: any;

  beforeEach(() => {
    prisma = {
      userOrganization: { findFirst: vi.fn().mockResolvedValue(null) },
    };
    repository = new CommsLinkRepository(prisma);
  });

  describe('isOrgMember', () => {
    it('only matches an enabled membership on an activated account', async () => {
      await repository.isOrgMember('org-1', 'user-1');

      expect(prisma.userOrganization.findFirst).toHaveBeenCalledWith({
        where: {
          organizationId: 'org-1',
          userId: 'user-1',
          disabled: false,
          user: { activated: true },
        },
      });
    });
  });
});
