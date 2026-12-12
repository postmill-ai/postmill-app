import { describe, it, expect, vi, beforeEach } from 'vitest';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { NotificationPreferenceService } from './notification-preference.service';
import {
  PrismaRepository,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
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

  const makeService = (
    repo: PrismaRepository<'notificationPreference'>,
    transaction?: PrismaTransaction
  ) => new NotificationPreferenceService(repo, transaction ?? ({} as any));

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
      service: makeService(makeRepo([]), transaction),
      tx,
      transaction,
    };
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('orgHasCategoryEnabled', () => {
    it('returns true when any org member has the category enabled on any channel', async () => {
      service = makeService(
        makeRepo([
          {
            masters: { email: true, push: true, inApp: true },
            categories: { agent: { email: false, push: false, inApp: true } },
          },
        ]) as any
      );

      const result = await service.orgHasCategoryEnabled('org-1', 'agent');
      expect(result).toBe(true);
    });

    it('returns false when no member has the category enabled', async () => {
      service = makeService(
        makeRepo([
          {
            masters: { email: true, push: true, inApp: true },
            categories: { agent: { email: false, push: false, inApp: false } },
          },
        ]) as any
      );

      const result = await service.orgHasCategoryEnabled('org-1', 'agent');
      expect(result).toBe(false);
    });

    it('returns false when the master channel is disabled even if the category toggle is on', async () => {
      service = makeService(
        makeRepo([
          {
            masters: { email: false, push: false, inApp: false },
            categories: { agent: { email: true, push: true, inApp: true } },
          },
        ]) as any
      );

      const result = await service.orgHasCategoryEnabled('org-1', 'agent');
      expect(result).toBe(false);
    });

    it('returns false when no preferences exist for the org', async () => {
      service = makeService(makeRepo([]) as any);

      const result = await service.orgHasCategoryEnabled('org-1', 'agent');
      expect(result).toBe(false);
    });

    it('backfills missing category keys from defaults before checking', async () => {
      service = makeService(
        makeRepo([
          {
            masters: { email: true, push: true, inApp: true },
            categories: {},
          },
        ]) as any
      );

      const result = await service.orgHasCategoryEnabled('org-1', 'agent');
      // Default agent toggles are all false, so no channel is enabled.
      expect(result).toBe(false);
    });
  });

  describe('getUserEmail', () => {
    it('returns the email from the preference row user relation', async () => {
      const findUnique = vi.fn().mockResolvedValue({
        user: { email: 'a@b.com' },
      });
      service = makeService({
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
      service = makeService({
        model: { notificationPreference: { findUnique } },
      } as any);

      await expect(service.getUserEmail('user-1')).resolves.toBeNull();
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

    it('runs the beforePersist callback after locking and before the upsert', async () => {
      const { service, tx } = makeTransactionalService(row);
      const beforePersist = vi.fn().mockResolvedValue(undefined);

      await service.updatePreferences(
        'user-1',
        { digestFrequency: 'instant' },
        beforePersist
      );

      expect(beforePersist).toHaveBeenCalledWith(
        expect.objectContaining({ digestFrequency: 'daily' })
      );
      expect(
        tx.$executeRaw.mock.invocationCallOrder[0]
      ).toBeLessThan(beforePersist.mock.invocationCallOrder[0]);
      expect(
        beforePersist.mock.invocationCallOrder[0]
      ).toBeLessThan(
        tx.notificationPreference.upsert.mock.invocationCallOrder[0]
      );
    });
  });

  describe('withUserLocks', () => {
    it('locks unique users in a stable order and runs the callback in the transaction', async () => {
      const { service, tx, transaction } = makeTransactionalService(null);
      const fn = vi.fn().mockResolvedValue(undefined);

      await service.withUserLocks(['user-b', 'user-a', 'user-b'], fn);

      expect(transaction.model.$transaction).toHaveBeenCalledTimes(1);
      expect(tx.$executeRaw).toHaveBeenCalledTimes(2);
      expect(
        tx.$executeRaw.mock.invocationCallOrder[1]
      ).toBeLessThan(fn.mock.invocationCallOrder[0]);
      expect(fn).toHaveBeenCalledTimes(1);
    });

    it('runs the callback without opening a transaction when there are no users', async () => {
      const { service, transaction } = makeTransactionalService(null);
      const fn = vi.fn().mockResolvedValue(undefined);

      await service.withUserLocks([], fn);

      expect(transaction.model.$transaction).not.toHaveBeenCalled();
      expect(fn).toHaveBeenCalledTimes(1);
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
});
