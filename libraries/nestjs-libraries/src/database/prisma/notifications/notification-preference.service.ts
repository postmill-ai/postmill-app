import { Injectable } from '@nestjs/common';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { CommsLinkRepository } from '@postmill-ai/nestjs-libraries/comms/comms-link.repository';
import { Prisma } from '@prisma/client';
import {
  ChannelToggles,
  DigestFrequency,
  NotificationCategory,
  UpdateNotificationPreferenceDto,
} from '@postmill-ai/nestjs-libraries/dtos/notifications/notification-preference.dto';

type JsonInput = Prisma.InputJsonValue;

const NOTIFICATION_PREFERENCE_LOCK_PREFIX = 'notification-preference:';

/**
 * Key for the per-user transaction advisory lock shared by preference saves and
 * digest routing. Both paths must derive it here so a routing read+enqueue can
 * never interleave with a frequency change.
 */
export const notificationPreferenceLockKey = (userId: string): string =>
  `${NOTIFICATION_PREFERENCE_LOCK_PREFIX}${userId}`;

export interface NotificationPreferenceData {
  masters: ChannelToggles;
  categories: Record<NotificationCategory, ChannelToggles>;
  digestFrequency: DigestFrequency;
}


export interface NotificationPreferenceData {
  masters: ChannelToggles;
  categories: Record<NotificationCategory, ChannelToggles>;
  digestFrequency: DigestFrequency;
}

/** Full transaction client handed to locked callbacks. */
export type NotificationPreferenceClient = Prisma.TransactionClient;

/** Delegate shape shared by the root client and a transaction client. */
type NotificationPreferenceDelegate = Pick<
  PrismaService,
  'notificationPreference'
>;

export interface NotificationPreferenceUpdateHooks {
  /**
   * Runs inside the locked transaction after reading the committed row and
   * before the upsert. Must stay database-only: the advisory lock and the
   * transaction's 5 s timeout are still in scope.
   */
  beforePersist?: (
    current: NotificationPreferenceData,
    client: NotificationPreferenceClient
  ) => Promise<void>;
  /**
   * Runs after the preference write has committed, outside the advisory lock,
   * so it may perform provider I/O (for example flushing a digest). A throw
   * rejects `updatePreferences`; the saved row stays committed unless the
   * caller compensates.
   */
  afterCommit?: (
    current: NotificationPreferenceData,
    saved: NotificationPreferenceData
  ) => Promise<void>;
}


export const DEFAULT_CATEGORY_TOGGLES: Record<NotificationCategory, ChannelToggles> = {
  post_published: { email: true, push: false, inApp: true },
  post_failed: { email: true, push: true, inApp: true },
  channels: { email: true, push: true, inApp: true },
  comments: { email: true, push: false, inApp: true },
  budget: { email: true, push: false, inApp: true },
  media: { email: false, push: false, inApp: true },
  announcements: { email: true, push: false, inApp: true },
  streak: { email: true, push: false, inApp: true },
  agent: { email: false, push: false, inApp: false },
  analytics: { email: true, push: false, inApp: true },
};

export const DEFAULT_MASTERS: ChannelToggles = {
  email: true,
  push: true,
  inApp: true,
};

@Injectable()
export class NotificationPreferenceService {
  constructor(
    private _preferences: PrismaRepository<'notificationPreference'>,
    // Comms is the fourth delivery bucket: its opt-ins live on CommsUserLink,
    // not NotificationPreference, so org eligibility must consult both.
    private _commsLinks: CommsLinkRepository,
    private _transaction: PrismaTransaction
  ) {}

  private _defaultData(): NotificationPreferenceData {
    return {
      masters: { ...DEFAULT_MASTERS },
      categories: { ...DEFAULT_CATEGORY_TOGGLES },
      digestFrequency: 'instant',
    };
  }

  toData(row: any): NotificationPreferenceData {
    const defaults = this._defaultData();
    const mergedCategories = { ...defaults.categories };
    const rowCategories = row.categories ?? {};
    for (const cat of Object.keys(mergedCategories) as NotificationCategory[]) {
      mergedCategories[cat] = { ...mergedCategories[cat], ...(rowCategories[cat] ?? {}) };
    }
    return {
      masters: { ...defaults.masters, ...(row.masters ?? {}) },
      categories: mergedCategories,
      digestFrequency: (row.digestFrequency as DigestFrequency) ?? defaults.digestFrequency,
    };
  }

  async getPreferences(userId: string): Promise<NotificationPreferenceData> {
    const row = await this._preferences.model.notificationPreference.findUnique({
      where: { userId },
    });

    if (!row) {
      return this._defaultData();
    }

    return this.toData(row);
  }

  /** Recipient address for digest reconciliation; null if the user has no preference row. */
  async getUserEmail(userId: string): Promise<string | null> {
    const row = await this._preferences.model.notificationPreference.findUnique({
      where: { userId },
      select: { user: { select: { email: true } } },
    });

    return row?.user.email ?? null;
  }

  async ensureDefaults(userId: string): Promise<NotificationPreferenceData> {
    const existing = await this._preferences.model.notificationPreference.findUnique({
      where: { userId },
    });

    if (existing) {
      return this.toData(existing);
    }

    const defaults = this._defaultData();
    const created = await this._preferences.model.notificationPreference.create({
      data: {
        userId,
        masters: defaults.masters as unknown as JsonInput,
        categories: defaults.categories as unknown as JsonInput,
        digestFrequency: defaults.digestFrequency,
      },
    });

    return this.toData(created);
  }
  async ensureDefaultsForUsers(
    userIds: string[]
  ): Promise<Record<string, NotificationPreferenceData>> {
    if (userIds.length === 0) {
      return {};
    }

    const existingRows = await this._preferences.model.notificationPreference.findMany({
      where: { userId: { in: userIds } },
    });

    const result: Record<string, NotificationPreferenceData> = {};
    const existingIds = new Set<string>();

    for (const row of existingRows) {
      result[row.userId] = this.toData(row);
      existingIds.add(row.userId);
    }

    const missingUserIds = userIds.filter((id) => !existingIds.has(id));

    if (missingUserIds.length > 0) {
      const defaults = this._defaultData();
      await this._preferences.model.notificationPreference.createMany({
        data: missingUserIds.map((userId) => ({
          userId,
          masters: defaults.masters as unknown as JsonInput,
          categories: defaults.categories as unknown as JsonInput,
          digestFrequency: defaults.digestFrequency,
        })),
        skipDuplicates: true,
      });

      // `skipDuplicates` discards inserted rows and silently skips any row a
      // concurrent `updatePreferences` committed first. Re-read the set so
      // callers (notification fan-out in particular) receive the persisted
      // winners instead of falling back to defaults over a concurrent opt-out.
      // The unique `userId` constraint waits for a competing insert transaction
      // to finish, so its committed winner is visible to this read.
      const persistedRows =
        await this._preferences.model.notificationPreference.findMany({
          where: { userId: { in: missingUserIds } },
        });
      const persistedIds = new Set<string>();
      for (const row of persistedRows) {
        result[row.userId] = this.toData(row);
        persistedIds.add(row.userId);
      }

      for (const userId of missingUserIds) {
        if (persistedIds.has(userId)) continue;
        // Return a deep copy of the defaults so callers cannot mutate the shared
        // default object (or its nested category toggles) for other users.
        result[userId] = this.toData({});
      }
    }

    return result;
  }

  async withUserLocks(
    userIds: string[],
    fn: (client: NotificationPreferenceClient) => Promise<void>
  ): Promise<void> {
    const uniqueUserIds = Array.from(new Set(userIds)).sort();

    await this._transaction.model.$transaction(async (tx) => {
      for (const userId of uniqueUserIds) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${notificationPreferenceLockKey(
          userId
        )}, 0))`;
      }
      // Hand the transaction client to the callback so every locked read and
      // write uses the same pooled connection instead of borrowing a second
      // one while the lock is held.
      await fn(tx);
    });
  }

  async updatePreferences(
    userId: string,
    body: UpdateNotificationPreferenceDto,
    hooks: NotificationPreferenceUpdateHooks = {}
  ): Promise<NotificationPreferenceData> {
    const { current, saved } = await this._transaction.model.$transaction(
      async (tx) => {
        // Serialize the read-merge-write per user. A transaction alone is not
        // enough under READ COMMITTED: two requests can read the same pre-write
        // JSON and each write a snapshot built from it, so whichever commits
        // last restores fields the other request just changed. The
        // transaction-scoped advisory lock makes the second request observe the
        // first request's committed row before it merges its patch. Digest
        // routing takes the same lock, so `beforePersist` must run here:
        // reconciling outside it would leave a window where routing reads the
        // old frequency and queues a row after the reconciliation already ran.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${notificationPreferenceLockKey(
          userId
        )}, 0))`;

        const row = await tx.notificationPreference.findUnique({
          where: { userId },
        });
        const current = row ? this.toData(row) : this._defaultData();

        // Database-only work: the lock and the transaction timeout are still
        // in scope, so no provider I/O may run here.
        if (hooks.beforePersist) {
          await hooks.beforePersist(current, tx);
        }

        const nextMasters: ChannelToggles = body.masters
          ? { ...current.masters, ...body.masters }
          : current.masters;

        const nextCategories: Record<NotificationCategory, ChannelToggles> = {
          ...current.categories,
        };
        if (body.categories) {
          for (const cat of Object.keys(nextCategories) as NotificationCategory[]) {
            const incoming = (
              body.categories as Record<
                NotificationCategory,
                Partial<ChannelToggles>
              >
            )[cat];
            if (incoming) {
              nextCategories[cat] = { ...nextCategories[cat], ...incoming };
            }
          }
        }

        const digestFrequency = body.digestFrequency ?? current.digestFrequency;
        const updated = await tx.notificationPreference.upsert({
          where: { userId },
          create: {
            userId,
            masters: nextMasters as unknown as JsonInput,
            categories: nextCategories as unknown as JsonInput,
            digestFrequency,
          },
          update: {
            masters: nextMasters as unknown as JsonInput,
            categories: nextCategories as unknown as JsonInput,
            digestFrequency,
          },
        });

        return { current, saved: this.toData(updated) };
      }
    );

    // Provider I/O belongs here, after the transaction and its advisory lock
    // have been released.
    if (hooks.afterCommit) {
      await hooks.afterCommit(current, saved);
    }

    return saved;
  }

  /**
   * Compensation for a failed `afterCommit` flush: put the previous frequency
   * back when the row still holds the value this write persisted. If another
   * preference save has since changed the frequency, leave it alone.
   */
  async restoreDigestFrequency(
    userId: string,
    expectedFrequency: DigestFrequency,
    previousFrequency: DigestFrequency
  ): Promise<void> {
    if (expectedFrequency === previousFrequency) return;

    await this._transaction.model.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${notificationPreferenceLockKey(
        userId
      )}, 0))`;

      const row = await tx.notificationPreference.findUnique({
        where: { userId },
        select: { digestFrequency: true },
      });
      if (row?.digestFrequency !== expectedFrequency) return;

      await tx.notificationPreference.update({
        where: { userId },
        data: { digestFrequency: previousFrequency },
      });
    });
  }

  async isChannelEnabled(
    userId: string,
    category: NotificationCategory,
    channel: keyof ChannelToggles
  ): Promise<boolean> {
    const prefs = await this.getPreferences(userId);
    return prefs.masters[channel] && prefs.categories[category][channel];
  }

  /**
   * Whether the org has at least one *deliverable* recipient for `category`.
   * That means an active member with a non-disabled membership that opted in on
   * at least one standard channel (email/push/in-app), or a linked comms app
   * whose per-link category checkbox is on. Inactive/disabled members must not
   * keep org-wide jobs (e.g. the weekly agent digest) alive on their own.
   */
  async orgHasCategoryEnabled(
    orgId: string,
    category: NotificationCategory
  ): Promise<boolean> {
    const rows = await this._preferences.model.notificationPreference.findMany({
      where: {
        user: {
          activated: true,
          organizations: {
            some: {
              organizationId: orgId,
              disabled: false,
            },
          },
        },
      },
    });

    for (const row of rows) {
      const prefs = this.toData(row);
      const cat = prefs.categories[category];
      if (!cat) continue;
      for (const channel of Object.keys(prefs.masters) as Array<keyof ChannelToggles>) {
        if (prefs.masters[channel] && cat[channel]) {
          return true;
        }
      }
    }

    return this._commsLinks.hasCategoryOptInForOrg(orgId, category);
  }

  async getDigestFrequencies(
    userIds: string[],
    client: NotificationPreferenceDelegate = this._preferences.model
  ): Promise<Record<string, DigestFrequency>> {
    if (userIds.length === 0) return {};
    const rows = await client.notificationPreference.findMany({
      where: { userId: { in: userIds } },
      select: { userId: true, digestFrequency: true },
    });
    return rows.reduce((acc, row) => {
      acc[row.userId] = row.digestFrequency as DigestFrequency;
      return acc;
    }, {} as Record<string, DigestFrequency>);
  }

  async getPreferencesByDigestFrequency(
    frequency: DigestFrequency,
    options: { requirePendingQueue?: boolean } = {}
  ): Promise<Array<{ userId: string; user: { email: string } }>> {
    return this._preferences.model.notificationPreference.findMany({
      where: {
        digestFrequency: frequency,
        user: {
          activated: true,
          organizations: {
            some: {
              disabled: false,
            },
          },
          // The instant sweep only needs users with queued rows. Filtering in
          // the preference query keeps the daily cron from loading every
          // instant-frequency account on the instance. Claimed batches live
          // in NotificationDigestDelivery while retries/cleanup are pending.
          ...(options.requirePendingQueue
            ? {
                OR: [
                  { notificationDigestQueues: { some: {} } },
                  { notificationDigestDeliveries: { some: {} } },
                ],
              }
            : {}),
        },
      },
      select: {
        userId: true,
        user: { select: { email: true } },
      },
    });
  }
}
