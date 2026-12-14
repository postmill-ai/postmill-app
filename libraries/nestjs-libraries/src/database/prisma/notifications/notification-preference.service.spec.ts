import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  NotificationPreferenceService,
  DEFAULT_CATEGORY_TOGGLES,
} from './notification-preference.service';
import { PrismaRepository } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { CommsLinkRepository } from '@postmill-ai/nestjs-libraries/comms/comms-link.repository';

describe('NotificationPreferenceService', () => {
  let service: NotificationPreferenceService;

  const makeRepo = (rows: any[]): PrismaRepository<'notificationPreference'> =>
    ({
      model: {
        notificationPreference: {
          findUnique: vi.fn().mockResolvedValue(null),
          findMany: vi.fn().mockResolvedValue(rows),
        },
      },
    } as any);

  const makeCommsRepo = (enabled = false): CommsLinkRepository =>
    ({
      hasCategoryOptInForOrg: vi.fn().mockResolvedValue(enabled),
    } as any);

  const build = (
    rows: any[],
    commsEnabled = false,
    commsRepo = makeCommsRepo(commsEnabled)
  ) => {
    const repo = makeRepo(rows);
    service = new NotificationPreferenceService(
      repo as any,
      commsRepo as any
    );
    return { repo, commsRepo };
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('orgHasCategoryEnabled', () => {
    it('returns true when any org member has the category enabled on any channel', async () => {
      build([
        {
          masters: { email: true, push: true, inApp: true },
          categories: { agent: { email: false, push: false, inApp: true } },
        },
      ]);

      const result = await service.orgHasCategoryEnabled('org-1', 'agent');
      expect(result).toBe(true);
    });

    it('returns false when no member has the category enabled', async () => {
      build([
        {
          masters: { email: true, push: true, inApp: true },
          categories: { agent: { email: false, push: false, inApp: false } },
        },
      ]);

      const result = await service.orgHasCategoryEnabled('org-1', 'agent');
      expect(result).toBe(false);
    });

    it('returns false when the master channel is disabled even if the category toggle is on', async () => {
      build([
        {
          masters: { email: false, push: false, inApp: false },
          categories: { agent: { email: true, push: true, inApp: true } },
        },
      ]);

      const result = await service.orgHasCategoryEnabled('org-1', 'agent');
      expect(result).toBe(false);
    });

    it('returns false when no preferences exist for the org', async () => {
      build([]);

      const result = await service.orgHasCategoryEnabled('org-1', 'agent');
      expect(result).toBe(false);
    });

    it('backfills missing category keys from defaults before checking', async () => {
      build([
        {
          masters: { email: true, push: true, inApp: true },
          categories: {},
        },
      ]);

      const result = await service.orgHasCategoryEnabled('org-1', 'agent');
      // Default agent toggles are all false, so no channel is enabled.
      expect(result).toBe(false);
    });

    it('returns true for a comms-only opt-in even when standard toggles are off', async () => {
      const commsRepo = makeCommsRepo(true);
      build([], false, commsRepo);

      const result = await service.orgHasCategoryEnabled('org-1', 'agent');

      expect(result).toBe(true);
      expect(commsRepo.hasCategoryOptInForOrg).toHaveBeenCalledWith(
        'org-1',
        'agent'
      );
    });

    it('only considers activated users with an enabled membership', async () => {
      const { repo } = build([], false, makeCommsRepo(false));

      await service.orgHasCategoryEnabled('org-1', 'agent');

      expect(
        repo.model.notificationPreference.findMany
      ).toHaveBeenCalledWith({
        where: {
          user: {
            activated: true,
            organizations: {
              some: {
                organizationId: 'org-1',
                disabled: false,
              },
            },
          },
        },
      });
    });
  });

  it('defaults the agent category to off so members must opt in explicitly', () => {
    expect(DEFAULT_CATEGORY_TOGGLES.agent).toEqual({
      email: false,
      push: false,
      inApp: false,
    });
  });
});
