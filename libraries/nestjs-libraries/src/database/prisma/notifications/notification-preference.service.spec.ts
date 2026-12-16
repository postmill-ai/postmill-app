import { describe, it, expect, vi, beforeEach } from 'vitest';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  NotificationPreferenceService,
  DEFAULT_CATEGORY_TOGGLES,
} from './notification-preference.service';
import {
  PrismaRepository,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { CommsLinkRepository } from '@postmill-ai/nestjs-libraries/comms/comms-link.repository';
import { UpdateNotificationPreferenceDto } from '@postmill-ai/nestjs-libraries/dtos/notifications/notification-preference.dto';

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
      commsRepo as any,
      {} as any
    );
    return { repo, commsRepo };
  };

  const makeTransactionalService = (row: any) => {
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      notificationPreference: {
        findUnique: vi.fn().mockResolvedValue(row),
        upsert: vi.fn().mockImplementation(async ({ create, update: patch }) => ({
          ...(row ?? create),
          ...patch,
        })),
      },
    };
    const transaction = {
      model: {
        $transaction: vi.fn(async (cb: (client: typeof tx) => unknown) =>
          cb(tx)
        ),
      },
    } as unknown as PrismaTransaction;
    return {
      service: new NotificationPreferenceService(
        makeRepo([]) as any,
        makeCommsRepo(false) as any,
        transaction
      ),
      tx,
      transaction,
    };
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

  describe('updatePreferences', () => {
    const row = {
      userId: 'user-1',
      masters: { email: true, push: true, inApp: true },
      categories: {
        agent: { email: false, push: false, inApp: false },
        media: { email: true, push: false, inApp: false },
      },
      digestFrequency: 'daily',
    };

    it('takes the per-user advisory lock before reading the row', async () => {
      const { service, tx } = makeTransactionalService(row);

      await service.updatePreferences('user-1', {
        masters: { email: false },
      });

      expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
      expect(
        tx.$executeRaw.mock.invocationCallOrder[0]
      ).toBeLessThan(tx.notificationPreference.findUnique.mock.invocationCallOrder[0]);
    });

    it('merges a partial master change without touching other channels or categories', async () => {
      const { service, tx } = makeTransactionalService(row);

      const result = await service.updatePreferences('user-1', {
        masters: { email: false },
      });

      expect(result.masters).toEqual({ email: false, push: true, inApp: true });
      expect(result.categories.agent).toEqual(row.categories.agent);
      expect(result.categories.media).toEqual(row.categories.media);
      expect(result.digestFrequency).toBe('daily');
      expect(tx.notificationPreference.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            masters: { email: false, push: true, inApp: true },
            categories: expect.objectContaining(row.categories),
            digestFrequency: 'daily',
          }),
        })
      );
    });

    it('merges a single changed category channel without clobbering masters or sibling channels', async () => {
      const { service } = makeTransactionalService(row);

      const result = await service.updatePreferences('user-1', {
        categories: { agent: { inApp: true } },
      });

      expect(result.masters).toEqual({ email: true, push: true, inApp: true });
      expect(result.categories.agent).toEqual({
        email: false,
        push: false,
        inApp: true,
      });
      expect(result.categories.media).toEqual(row.categories.media);
    });

    it('applies the user default row when no preference exists yet', async () => {
      const { service } = makeTransactionalService(null);

      const result = await service.updatePreferences('user-1', {
        digestFrequency: 'weekly',
      });

      expect(result.digestFrequency).toBe('weekly');
      expect(result.masters).toEqual({ email: true, push: true, inApp: true });
    });
  });

  describe('UpdateNotificationPreferenceDto', () => {
    const validateBody = (body: Record<string, unknown>) =>
      validate(plainToInstance(UpdateNotificationPreferenceDto, body));

    it('accepts a patch with only one master channel', async () => {
      await expect(validateBody({ masters: { email: false } })).resolves.toEqual(
        []
      );
    });

    it('accepts a patch with only one category channel', async () => {
      await expect(
        validateBody({ categories: { agent: { inApp: true } } })
      ).resolves.toEqual([]);
    });
  });

  describe('getUserEmail', () => {
    it('returns the email from the preference row user relation', async () => {
      const findUnique = vi.fn().mockResolvedValue({
        user: { email: 'a@b.com' },
      });
      service = new NotificationPreferenceService({
        model: { notificationPreference: { findUnique } },
      } as any);

      await expect(service.getUserEmail('user-1')).resolves.toBe('a@b.com');
      expect(findUnique).toHaveBeenCalledWith({
        where: { userId: 'user-1' },
        select: { user: { select: { email: true } } },
      });
    });

    it('returns null when the user has no preference row', async () => {
      const findUnique = vi.fn().mockResolvedValue(null);
      service = new NotificationPreferenceService({
        model: { notificationPreference: { findUnique } },
      } as any);

      await expect(service.getUserEmail('user-1')).resolves.toBeNull();
    });
  });
});
