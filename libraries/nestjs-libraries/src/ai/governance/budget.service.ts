import { Injectable, Logger } from '@nestjs/common';
import {
  PrismaRepository,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { AiSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/ai-settings.service';
import { AiSettingsManager } from '@postmill-ai/nestjs-libraries/ai/ai-settings.manager';
import { NotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';

/**
 * Deployment-wide (super-admin) caps from AISystemSettings.budgetSettings —
 * alert-only. Per-org ceilings moved to Organization.aiBudget* (see
 * `_getOrgCaps`); the old `perOrgCaps` slice was migrated by BackfillService.
 */
export interface BudgetSettings {
  monthlyCap?: number;
  dailyCap?: number;
  alertThresholdPct?: number;
}

interface ProviderBudgetCaps {
  monthlyCap?: number;
  dailyCap?: number;
  alertThresholdPct?: number;
}

/** Org-wide ceiling across all providers; same shape as a provider's caps. */
type OrgBudgetCaps = ProviderBudgetCaps;

export interface BudgetCheckOptions {
  /**
   * Pre-flight gate only (outer/whole-run checks). No in-flight lease is
   * created, so this must not be used immediately before a provider call.
   */
  checkOnly?: boolean;
  /**
   * Conservative USD estimate for the provider call about to start. Defaults
   * to AI_BUDGET_RESERVATION_USD (1 USD) so concurrent calls cannot all spend
   * the same remaining headroom.
   */
  reservationUsd?: number;
}

export interface BudgetCheckResult {
  allowed: boolean;
  reason?: string;
  provider?: string;
  /** Set when admission reserved in-flight headroom; settle it in recordSpend. */
  reservationId?: string;
}

// Single enforcement kill-switch: covers both the org-wide ceiling and the
// per-provider caps. Alerts keep firing regardless.
const AI_PROVIDER_BUDGET_ENFORCE = process.env.AI_PROVIDER_BUDGET_ENFORCE !== 'false';
const PROVIDER_CAPS_CACHE_TTL = 60_000;
// Threshold alerts are deduped in Redis so a restart (or a second backend
// instance) cannot resend an alert for a window that already alerted.
const BUDGET_ALERT_KEY_PREFIX = 'ai:budget:alert';

function positiveNumberFromEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

// One in-flight call reserves a conservative slice of the remaining cap. A
// caller that knows a better estimate can pass `reservationUsd`; otherwise the
// default keeps admission safe without requiring a per-provider price lookup.
const AI_DEFAULT_RESERVATION_USD = positiveNumberFromEnv(
  'AI_BUDGET_RESERVATION_USD',
  1,
);
// Must comfortably exceed the longest provider call (streams included). An
// abandoned lease (crashed caller, provider hang) frees itself after this.
const AI_RESERVATION_TTL_MS = positiveNumberFromEnv(
  'AI_BUDGET_RESERVATION_TTL_MS',
  30 * 60_000,
);

@Injectable()
export class BudgetService {
  private readonly _logger = new Logger(BudgetService.name);
  private readonly DEFAULT_ALERT_THRESHOLD = 0.8;
  private readonly RESERVATION_BUFFER = 0.001;
  private readonly SPEND_ACCUMULATOR_TTL = 60_000;
  private readonly MAX_ORG_MAP_SIZE = 10_000;
  private readonly MAX_PROVIDER_MAP_SIZE = 50_000;
  // In-memory spend accumulator — tracks cumulative spend for the current month/day
  // to avoid re-querying the DB after each recordSpend call.
  private _spendAccum: {
    key: string;
    globalMonthly: number;
    globalDaily: number;
    orgMonthly: Map<string, number>;
    orgDaily: Map<string, number>;
    scopeMonthly: Map<string, number>;
    scopeDaily: Map<string, number>;
    providerMonthly: Map<string, number>;
    providerDaily: Map<string, number>;
    ts: number;
  } | null = null;

  private _sequenceNumber = 0;

  private _thresholdFired = new Set<string>();

  // 60s TTL cache for active provider budget caps to keep checkBudget cheap.
  private _providerCapsCache = new Map<
    string,
    { caps: ProviderBudgetCaps | null; ts: number }
  >();

  // Budget windows are UTC everywhere: enforcement, admission leases, alerts,
  // and the Usage tab (`getUsageSummary` uses `dayjs.utc()`). Building them with
  // the local Date constructor let a non-UTC server start a new day/month hours
  // early, so spend from earlier in the UTC day was ignored.
  private _getUtcWindows(now: Date = new Date()): {
    startOfMonth: Date;
    startOfDay: Date;
  } {
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth();
    return {
      startOfMonth: new Date(Date.UTC(year, month, 1)),
      startOfDay: new Date(Date.UTC(year, month, now.getUTCDate())),
    };
  }

  private _getAccumKey(now: Date = new Date()): string {
    return `${now.getUTCFullYear()}-${now.getUTCMonth()}::${now.getUTCFullYear()}-${now.getUTCMonth()}-${now.getUTCDate()}`;
  }

  // Each alert keys on the window of the totals it just read, not the wall
  // clock at check time: an await can cross midnight between the accumulator
  // rebuild and the alert, and the fresh key would dedupe the next window
  // before it can alert.
  private _alertMonth(): string {
    return this._spendAccum!.key.split('::')[0];
  }

  private _alertDay(): string {
    return this._spendAccum!.key.split('::')[1];
  }

  // End (exclusive) of the UTC window encoded in the accumulator key. The
  // dedupe TTL runs to this instant so a new window can alert again without
  // leaving stale keys behind.
  private _alertMonthEnd(): Date {
    const [year, month] = this._alertMonth().split('-').map(Number);
    return new Date(Date.UTC(year, month + 1, 1));
  }

  private _alertDayEnd(): Date {
    const [year, month, day] = this._alertDay().split('-').map(Number);
    return new Date(Date.UTC(year, month, day + 1));
  }

  /**
   * Atomically claim an alert for (scope, window). Redis `SET NX EX` is shared
   * by every backend instance and survives a restart, so the same window sends
   * one notification no matter how many processes handle the spend. The TTL
   * ends with the window. Without Redis (single-instance dev) fall back to the
   * in-process set; a Redis error must not suppress alerts, so it falls back
   * there too.
   */
  private async _claimAlert(
    alertKey: string,
    windowEnd: Date,
  ): Promise<boolean> {
    // Remember claims for this instance too: it avoids a duplicate if Redis
    // blips after an alert, and it makes the no-Redis dev path work.
    if (this._thresholdFired.has(alertKey)) return false;

    if (!process.env.REDIS_URL) {
      return this._claimAlertInMemory(alertKey);
    }

    const ttlSeconds = Math.max(
      1,
      Math.ceil((windowEnd.getTime() - Date.now()) / 1000),
    );
    try {
      const claimed = await ioRedis.set(
        `${BUDGET_ALERT_KEY_PREFIX}:${alertKey}`,
        '1',
        'EX',
        ttlSeconds,
        'NX',
      );
      this._thresholdFired.add(alertKey);
      return claimed === 'OK';
    } catch (err) {
      this._logger.warn(
        `BudgetService: alert dedupe claim failed for ${alertKey} (${(err as Error).message}); falling back to in-process dedupe`,
      );
      return this._claimAlertInMemory(alertKey);
    }
  }

  private _claimAlertInMemory(alertKey: string): boolean {
    if (this._thresholdFired.has(alertKey)) return false;
    this._thresholdFired.add(alertKey);
    return true;
  }

  private async _ensureAccum(): Promise<void> {
    const now = new Date();
    if (
      this._spendAccum &&
      this._spendAccum.key === this._getAccumKey(now) &&
      Date.now() - this._spendAccum.ts < this.SPEND_ACCUMULATOR_TTL
    ) {
      return;
    }

    // Keep dedupe keys for the current window and only drop keys from earlier
    // windows. Clearing the whole set let a threshold alert re-fire on every
    // 60s accumulator refresh, sending duplicate email and in-app notifications.
    const accumKey = this._getAccumKey(now);
    const [month, day] = accumKey.split('::');
    for (const key of this._thresholdFired) {
      if (
        !key.endsWith(`:monthly:${month}`) &&
        !key.endsWith(`:daily:${day}`)
      ) {
        this._thresholdFired.delete(key);
      }
    }

    const { startOfMonth, startOfDay } = this._getUtcWindows(now);

    const [totals, providerTotals] = await Promise.all([
      this._batchTotals(startOfMonth, startOfDay),
      this._batchProviderTotals(startOfMonth, startOfDay),
    ]);

    this._spendAccum = {
      key: accumKey,
      ...this._computeMaps(totals, providerTotals),
      ts: Date.now(),
    };
  }

  // Aggregate a _batchTotals result into per-global/org/scope/provider sums.
  private _computeMaps(
    totals: { monthly: Record<string, number>; daily: Record<string, number> },
    providerTotals: { monthly: Record<string, number>; daily: Record<string, number> },
  ): {
    globalMonthly: number;
    globalDaily: number;
    orgMonthly: Map<string, number>;
    orgDaily: Map<string, number>;
    scopeMonthly: Map<string, number>;
    scopeDaily: Map<string, number>;
    providerMonthly: Map<string, number>;
    providerDaily: Map<string, number>;
  } {
    const orgMonthly = new Map<string, number>();
    const orgDaily = new Map<string, number>();
    const scopeMonthly = new Map<string, number>();
    const scopeDaily = new Map<string, number>();
    const providerMonthly = new Map<string, number>();
    const providerDaily = new Map<string, number>();

    for (const [key, val] of Object.entries(totals.monthly)) {
      if (key !== '__global::__any') {
        const [orgId] = key.split('::');
        orgMonthly.set(orgId, (orgMonthly.get(orgId) ?? 0) + val);
        scopeMonthly.set(key, (scopeMonthly.get(key) ?? 0) + val);
      }
    }
    for (const [key, val] of Object.entries(totals.daily)) {
      if (key !== '__global::__any') {
        const [orgId] = key.split('::');
        orgDaily.set(orgId, (orgDaily.get(orgId) ?? 0) + val);
        scopeDaily.set(key, (scopeDaily.get(key) ?? 0) + val);
      }
    }
    for (const [key, val] of Object.entries(providerTotals.monthly)) {
      providerMonthly.set(key, (providerMonthly.get(key) ?? 0) + val);
    }
    for (const [key, val] of Object.entries(providerTotals.daily)) {
      providerDaily.set(key, (providerDaily.get(key) ?? 0) + val);
    }

    return {
      globalMonthly: totals.monthly['__global::__any'] ?? 0,
      globalDaily: totals.daily['__global::__any'] ?? 0,
      orgMonthly,
      orgDaily,
      scopeMonthly,
      scopeDaily,
      providerMonthly,
      providerDaily,
    };
  }

  constructor(
    private _aiSettingsManager: AiSettingsManager,
    private _aiSettings: AiSettingsService,
    private _aiOrgProviderConfig: PrismaRepository<'aIOrgProviderConfig'>,
    private _spendLogRepo: PrismaRepository<'aISpendLog'>,
    private _notificationService: NotificationService,
    private _reservationRepo: PrismaRepository<'aIBudgetReservation'>,
    private _transaction: PrismaTransaction,
  ) {}

  private async _getCaps(): Promise<BudgetSettings> {
    const settings = await this._aiSettingsManager.getSettings();
    const caps: BudgetSettings | undefined = settings?.budgetSettings;
    return caps ?? {};
  }

  // 60s TTL cache for the org-wide ceiling; invalidated on save via
  // `invalidateOrgCaps` so the saving instance enforces immediately (other
  // instances converge within the TTL, same as provider caps).
  private _orgCapsCache = new Map<string, { caps: OrgBudgetCaps | null; ts: number }>();

  invalidateOrgCaps(organizationId: string) {
    this._orgCapsCache.delete(organizationId);
  }

  invalidateProviderCaps(organizationId: string, provider: string) {
    this._providerCapsCache.delete(`${organizationId}::${provider}`);
  }

  private async _getOrgCaps(organizationId: string): Promise<OrgBudgetCaps | null> {
    const cached = this._orgCapsCache.get(organizationId);
    if (cached && Date.now() - cached.ts < PROVIDER_CAPS_CACHE_TTL) {
      return cached.caps;
    }
    const row = await this._aiSettings.getOrgBudget(organizationId);
    const caps: OrgBudgetCaps | null = row
      ? {
          monthlyCap: row.monthlyCap ?? undefined,
          dailyCap: row.dailyCap ?? undefined,
          alertThresholdPct: row.alertThresholdPct ?? undefined,
        }
      : null;
    this._orgCapsCache.set(organizationId, { caps, ts: Date.now() });
    return caps;
  }

  // Live ledger read (not the 60s in-process accumulator): the org cap is a hard
  // ceiling, so the gate must see spend recorded by every instance.
  private async _orgSpend(
    organizationId: string,
    startOfMonth: Date,
    startOfDay: Date,
  ): Promise<{ monthly: number; daily: number }> {
    const [monthlyRows, dailyRows] = await Promise.all([
      this._spendLogRepo.model.aISpendLog.groupBy({
        by: ['organizationId'],
        where: { organizationId, createdAt: { gte: startOfMonth } },
        _sum: { costUsd: true },
      }),
      this._spendLogRepo.model.aISpendLog.groupBy({
        by: ['organizationId'],
        where: { organizationId, createdAt: { gte: startOfDay } },
        _sum: { costUsd: true },
      }),
    ]);
    const sum = (rows: Array<{ _sum?: { costUsd?: number | null } }>) =>
      rows.reduce((acc, r) => acc + (r._sum?.costUsd ?? 0), 0);
    return { monthly: sum(monthlyRows), daily: sum(dailyRows) };
  }

  private async _getProviderCaps(
    organizationId: string,
    provider: string,
  ): Promise<ProviderBudgetCaps | null> {
    const key = `${organizationId}::${provider}`;
    const cached = this._providerCapsCache.get(key);
    if (cached && Date.now() - cached.ts < PROVIDER_CAPS_CACHE_TTL) {
      return cached.caps;
    }

    // No isActive filter: the provider that actually serves a paid call is not
    // necessarily the org's primary. Category defaults resolve any enabled,
    // configured provider, and the fallback provider is used as-is, so filtering
    // on isActive silently dropped their caps (null caps ⇒ checkBudget allows).
    // Prefer the active row, then an enabled row, then the newest one, keeping
    // the lookup deterministic when several versions exist for one identifier.
    const row = await this._aiOrgProviderConfig.model.aIOrgProviderConfig.findFirst({
      where: { organizationId, identifier: provider },
      orderBy: [{ isActive: 'desc' }, { enabled: 'desc' }, { createdAt: 'desc' }],
      select: {
        budgetMonthlyCap: true,
        budgetDailyCap: true,
        budgetAlertThresholdPct: true,
      },
    });

    const caps: ProviderBudgetCaps | null = row
      ? {
          monthlyCap: row.budgetMonthlyCap ?? undefined,
          dailyCap: row.budgetDailyCap ?? undefined,
          alertThresholdPct: row.budgetAlertThresholdPct ?? undefined,
        }
      : null;

    this._providerCapsCache.set(key, { caps, ts: Date.now() });
    return caps;
  }

  private async _providerSpend(
    organizationId: string,
    provider: string,
    startOfMonth: Date,
    startOfDay: Date,
  ): Promise<{ monthly: number; daily: number }> {
    const [monthlyRows, dailyRows] = await Promise.all([
      this._spendLogRepo.model.aISpendLog.groupBy({
        by: ['organizationId', 'provider'],
        where: { organizationId, provider, createdAt: { gte: startOfMonth } },
        _sum: { costUsd: true },
      }),
      this._spendLogRepo.model.aISpendLog.groupBy({
        by: ['organizationId', 'provider'],
        where: { organizationId, provider, createdAt: { gte: startOfDay } },
        _sum: { costUsd: true },
      }),
    ]);

    const monthly = monthlyRows.reduce(
      (s, r) => s + (r._sum?.costUsd ?? 0),
      0,
    );
    const daily = dailyRows.reduce(
      (s, r) => s + (r._sum?.costUsd ?? 0),
      0,
    );
    return { monthly, daily };
  }

  private async _batchTotals(
    startOfMonth: Date,
    startOfDay: Date,
    organizationId?: string,
  ): Promise<{ monthly: Record<string, number>; daily: Record<string, number> }> {
    // When an org is given, scope the aggregation to that org (cheap, indexed) instead of
    // scanning the whole ledger. Callers that need true cross-org global totals pass no org.
    const orgFilter = organizationId ? { organizationId } : {};
    const [monthlyRows, dailyRows] = await Promise.all([
      this._spendLogRepo.model.aISpendLog.groupBy({
        by: ['organizationId', 'scope'],
        where: { ...orgFilter, createdAt: { gte: startOfMonth } },
        _sum: { costUsd: true },
      }),
      this._spendLogRepo.model.aISpendLog.groupBy({
        by: ['organizationId', 'scope'],
        where: { ...orgFilter, createdAt: { gte: startOfDay } },
        _sum: { costUsd: true },
      }),
    ]);

    const monthly: Record<string, number> = {};
    for (const row of monthlyRows) {
      const key = `${row.organizationId ?? '__global'}::${row.scope ?? '__any'}`;
      monthly[key] = (monthly[key] ?? 0) + (row._sum?.costUsd ?? 0);
    }
    const globalMonthly = monthlyRows.reduce((s, r) => s + (r._sum?.costUsd ?? 0), 0);
    monthly['__global::__any'] = globalMonthly;

    const daily: Record<string, number> = {};
    for (const row of dailyRows) {
      const key = `${row.organizationId ?? '__global'}::${row.scope ?? '__any'}`;
      daily[key] = (daily[key] ?? 0) + (row._sum?.costUsd ?? 0);
    }
    const globalDaily = dailyRows.reduce((s, r) => s + (r._sum?.costUsd ?? 0), 0);
    daily['__global::__any'] = globalDaily;

    return { monthly, daily };
  }

  private async _batchProviderTotals(
    startOfMonth: Date,
    startOfDay: Date,
    organizationId?: string,
  ): Promise<{ monthly: Record<string, number>; daily: Record<string, number> }> {
    const orgFilter = organizationId ? { organizationId } : {};
    const [monthlyRows, dailyRows] = await Promise.all([
      this._spendLogRepo.model.aISpendLog.groupBy({
        by: ['organizationId', 'provider'],
        where: { ...orgFilter, createdAt: { gte: startOfMonth } },
        _sum: { costUsd: true },
      }),
      this._spendLogRepo.model.aISpendLog.groupBy({
        by: ['organizationId', 'provider'],
        where: { ...orgFilter, createdAt: { gte: startOfDay } },
        _sum: { costUsd: true },
      }),
    ]);

    const monthly: Record<string, number> = {};
    for (const row of monthlyRows) {
      const key = `${row.organizationId ?? '__global'}::${row.provider}`;
      monthly[key] = (monthly[key] ?? 0) + (row._sum?.costUsd ?? 0);
    }

    const daily: Record<string, number> = {};
    for (const row of dailyRows) {
      const key = `${row.organizationId ?? '__global'}::${row.provider}`;
      daily[key] = (daily[key] ?? 0) + (row._sum?.costUsd ?? 0);
    }

    return { monthly, daily };
  }

  private _reservationAmount(requested?: number): number {
    if (requested === undefined) return AI_DEFAULT_RESERVATION_USD;
    const value = Number(requested);
    return Number.isFinite(value) && value > 0 ? value : 0;
  }

  // All admission and settlement for one organization is serialized by a
  // transaction-scoped advisory lock. The lock is held only for the short
  // check/insert or insert/delete transaction, never for the provider call.
  private async _lockOrganization(tx: any, organizationId: string): Promise<void> {
    // Namespaced per subsystem: seat admission also locks by organization id
    // (KAN-1035), and holding one while waiting on the other would deadlock.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${organizationId}:ai_budget`}))`;
  }

  private async _reservedIn(
    tx: any,
    organizationId: string,
    provider: string | undefined,
    now: Date,
  ): Promise<number> {
    const rows = await tx.aIBudgetReservation.groupBy({
      by: ['provider'],
      where: {
        organizationId,
        expiresAt: { gte: now },
        ...(provider ? { provider } : {}),
      },
      _sum: { amountUsd: true },
    });
    return rows.reduce(
      (sum: number, row: { _sum?: { amountUsd?: number | null } }) =>
        sum + (row._sum?.amountUsd ?? 0),
      0,
    );
  }

  private async _spendIn(
    tx: any,
    organizationId: string,
    provider: string | undefined,
    startOfMonth: Date,
    startOfDay: Date,
  ): Promise<{ monthly: number; daily: number }> {
    const where = {
      organizationId,
      ...(provider ? { provider } : {}),
    };
    const [monthlyRows, dailyRows] = await Promise.all([
      tx.aISpendLog.groupBy({
        by: provider ? ['organizationId', 'provider'] : ['organizationId'],
        where: { ...where, createdAt: { gte: startOfMonth } },
        _sum: { costUsd: true },
      }),
      tx.aISpendLog.groupBy({
        by: provider ? ['organizationId', 'provider'] : ['organizationId'],
        where: { ...where, createdAt: { gte: startOfDay } },
        _sum: { costUsd: true },
      }),
    ]);
    const sum = (rows: Array<{ _sum?: { costUsd?: number | null } }>) =>
      rows.reduce((acc, row) => acc + (row._sum?.costUsd ?? 0), 0);
    return { monthly: sum(monthlyRows), daily: sum(dailyRows) };
  }

  private async _admitWithReservation(args: {
    scope: string;
    organizationId: string;
    provider?: string;
    orgCaps: OrgBudgetCaps | null;
    providerCaps: ProviderBudgetCaps | null;
    amountUsd: number;
    startOfMonth: Date;
    startOfDay: Date;
  }): Promise<BudgetCheckResult> {
    const {
      scope,
      organizationId,
      provider,
      orgCaps,
      providerCaps,
      amountUsd,
      startOfMonth,
      startOfDay,
    } = args;
    const buffer = this.RESERVATION_BUFFER;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + AI_RESERVATION_TTL_MS);
    const hasOrgCap =
      !!orgCaps && (orgCaps.monthlyCap != null || orgCaps.dailyCap != null);
    const hasProviderCap =
      !!provider &&
      !!providerCaps &&
      (providerCaps.monthlyCap != null || providerCaps.dailyCap != null);

    return this._transaction.model.$transaction(async (tx: any) => {
      await this._lockOrganization(tx, organizationId);
      // Expired leases are abandoned calls (crash/hang) — reclaim them before
      // deciding. Active leases count as already-spent headroom.
      await tx.aIBudgetReservation.deleteMany({
        where: { organizationId, expiresAt: { lt: now } },
      });

      // Lease only what is still admissible. The rejection rule stays the
      // release rule (`used >= cap - buffer`), so a caller is never rejected
      // merely because its conservative estimate exceeds a small remaining
      // headroom; instead it leases the headroom that is left.
      let leaseUsd = amountUsd;

      if (hasOrgCap) {
        const [spend, reserved] = await Promise.all([
          this._spendIn(tx, organizationId, undefined, startOfMonth, startOfDay),
          this._reservedIn(tx, organizationId, undefined, now),
        ]);
        const monthlyUsed = spend.monthly + reserved;
        if (orgCaps!.monthlyCap != null) {
          if (monthlyUsed >= orgCaps!.monthlyCap - buffer) {
            return { allowed: false, reason: 'org_budget_exceeded' };
          }
          leaseUsd = Math.min(leaseUsd, orgCaps!.monthlyCap - monthlyUsed);
        }
        const dailyUsed = spend.daily + reserved;
        if (orgCaps!.dailyCap != null) {
          if (dailyUsed >= orgCaps!.dailyCap - buffer) {
            return { allowed: false, reason: 'org_budget_exceeded' };
          }
          leaseUsd = Math.min(leaseUsd, orgCaps!.dailyCap - dailyUsed);
        }
      }

      if (hasProviderCap) {
        const [spend, reserved] = await Promise.all([
          this._spendIn(tx, organizationId, provider, startOfMonth, startOfDay),
          this._reservedIn(tx, organizationId, provider, now),
        ]);
        const monthlyUsed = spend.monthly + reserved;
        if (providerCaps!.monthlyCap != null) {
          if (monthlyUsed >= providerCaps!.monthlyCap - buffer) {
            return {
              allowed: false,
              reason: 'provider_budget_exceeded',
              provider,
            };
          }
          leaseUsd = Math.min(
            leaseUsd,
            providerCaps!.monthlyCap - monthlyUsed,
          );
        }
        const dailyUsed = spend.daily + reserved;
        if (providerCaps!.dailyCap != null) {
          if (dailyUsed >= providerCaps!.dailyCap - buffer) {
            return {
              allowed: false,
              reason: 'provider_budget_exceeded',
              provider,
            };
          }
          leaseUsd = Math.min(leaseUsd, providerCaps!.dailyCap - dailyUsed);
        }
      }

      const reservation = await tx.aIBudgetReservation.create({
        data: {
          organizationId,
          provider: provider ?? null,
          scope,
          amountUsd: leaseUsd,
          expiresAt,
        },
      });
      return { allowed: true, reservationId: reservation.id };
    });
  }

  async checkBudget(
    scope: string,
    organizationId?: string,
    provider?: string,
    options?: BudgetCheckOptions,
  ): Promise<BudgetCheckResult> {
    // Kill-switch for the enforcement rollout. Alerts continue to fire regardless.
    if (!AI_PROVIDER_BUDGET_ENFORCE) {
      return { allowed: true };
    }

    // Both gates are org-scoped: no org means nothing to enforce.
    if (!organizationId) {
      return { allowed: true };
    }

    const { startOfMonth, startOfDay } = this._getUtcWindows();
    const buffer = this.RESERVATION_BUFFER;

    // Org-wide ceiling first: it is the broader limit and applies even to
    // callers that resolve no single provider (designer, pipeline, digests).
    const orgCaps = await this._getOrgCaps(organizationId);
    const hasOrgCap =
      !!orgCaps && (orgCaps.monthlyCap != null || orgCaps.dailyCap != null);

    // Provider caps are BYOK per provider: no provider resolved means no provider gate.
    const caps = provider
      ? await this._getProviderCaps(organizationId, provider)
      : null;
    const hasProviderCap =
      !!provider &&
      !!caps &&
      (caps.monthlyCap != null || caps.dailyCap != null);

    if (!hasOrgCap && !hasProviderCap) {
      return { allowed: true };
    }

    // Pre-flight gates (whole-run checks, UI guards) must not create leases:
    // the actual model wrapper will do that immediately before its call.
    if (options?.checkOnly) {
      if (hasOrgCap) {
        const orgSpend = await this._orgSpend(
          organizationId,
          startOfMonth,
          startOfDay,
        );
        if (
          orgCaps!.monthlyCap != null &&
          orgSpend.monthly >= orgCaps!.monthlyCap - buffer
        ) {
          return { allowed: false, reason: 'org_budget_exceeded' };
        }
        if (
          orgCaps!.dailyCap != null &&
          orgSpend.daily >= orgCaps!.dailyCap - buffer
        ) {
          return { allowed: false, reason: 'org_budget_exceeded' };
        }
      }

      if (hasProviderCap) {
        const spend = await this._providerSpend(
          organizationId,
          provider!,
          startOfMonth,
          startOfDay,
        );
        if (
          caps!.monthlyCap != null &&
          spend.monthly >= caps!.monthlyCap - buffer
        ) {
          return {
            allowed: false,
            reason: 'provider_budget_exceeded',
            provider,
          };
        }
        if (caps!.dailyCap != null && spend.daily >= caps!.dailyCap - buffer) {
          return {
            allowed: false,
            reason: 'provider_budget_exceeded',
            provider,
          };
        }
      }

      return { allowed: true };
    }

    return this._admitWithReservation({
      scope,
      organizationId,
      provider,
      orgCaps,
      providerCaps: caps,
      amountUsd: this._reservationAmount(options?.reservationUsd),
      startOfMonth,
      startOfDay,
    });
  }

  // @reaatech/agent-budget-pricing — token→cost normalization. Lazy + guarded so an
  // unavailable package never blocks spend recording (falls back to the caller's costUsd).
  private _pricingEngine: any | null | false = null;

  private async _getPricingEngine(): Promise<any | null> {
    if (this._pricingEngine !== null) return this._pricingEngine || null;
    try {
      const { PricingEngine } = await import('@reaatech/agent-budget-pricing');
      this._pricingEngine = new PricingEngine();
    } catch (err) {
      this._logger.warn(`agent-budget-pricing unavailable: ${(err as Error).message}`);
      this._pricingEngine = false;
    }
    return this._pricingEngine || null;
  }

  // Price provider/model token usage with the pricing engine. Returns null when
  // the engine is unavailable, has no entry for the model, or fails, so callers
  // can fall back to their own estimate.
  private async _computeEngineCost(data: {
    provider: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
  }): Promise<number | null> {
    const engine = await this._getPricingEngine();
    if (!engine) return null;
    try {
      const computed = engine.computeCost(
        data.inputTokens ?? 0,
        data.outputTokens ?? 0,
        data.model,
        data.provider,
      );
      return typeof computed === 'number' && computed >= 0 ? computed : null;
    } catch (err) {
      this._logger.warn(`Pricing computeCost failed for ${data.provider}/${data.model}: ${(err as Error).message}`);
      return null;
    }
  }

  /**
   * Price an admission lease with the same provider/model pricing engine
   * `recordSpend` uses. Returns null when the engine has no entry, signalling
   * the caller to use its flat fallback rate.
   */
  async estimateCost(data: {
    provider: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
  }): Promise<number | null> {
    return this._computeEngineCost(data);
  }

  // Authoritative cost = caller-supplied costUsd when present; otherwise derive it from
  // tokens via the pricing engine (§6.1). Returns the input unchanged on any failure.
  // 0.2.0's PricingEngine throws BudgetError (NotFound) for models missing from its table;
  // catching here preserves the previous fallback to the caller-supplied cost instead of
  // failing every request for an unlisted model.
  private async _resolveCost(data: {
    provider: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
  }): Promise<number> {
    if (data.costUsd && data.costUsd > 0) return data.costUsd;
    const computed = await this._computeEngineCost(data);
    return computed ?? data.costUsd;
  }

  /** Drop a lease when a provider call fails before it can record real spend. */
  async releaseReservation(reservationId?: string): Promise<void> {
    if (!reservationId) return;
    try {
      await this._reservationRepo.model.aIBudgetReservation.deleteMany({
        where: { id: reservationId },
      });
    } catch (err) {
      this._logger.warn(
        `BudgetService: failed to release reservation ${reservationId}: ${(err as Error).message}`,
      );
    }
  }

  private async _releaseInTx(
    tx: any,
    organizationId: string,
    reservationId: string | undefined,
  ): Promise<void> {
    if (!reservationId) return;
    await tx.aIBudgetReservation.deleteMany({
      where: { id: reservationId, organizationId },
    });
  }

  private async _persistSpend(spend: {
    id?: string;
    organizationId?: string;
    userId?: string;
    provider: string;
    model: string;
    scope: string;
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
    reservationId?: string;
  }): Promise<void> {
    const { reservationId, ...log } = spend;
    if (!log.organizationId) {
      await this._aiSettings.createSpendLog(log);
      return;
    }

    // Write the ledger row and drop the lease together; the admission lock
    // prevents another instance from observing spend before the lease is
    // released (or a released lease before the spend lands).
    await this._transaction.model.$transaction(async (tx: any) => {
      await this._lockOrganization(tx, log.organizationId!);
      await tx.aISpendLog.create({ data: log });
      await this._releaseInTx(tx, log.organizationId!, reservationId);
    });
  }

  // Add a signed ledger amount to the in-process accumulator. Positive for spend,
  // negative for a compensating credit. Kept separate from recordSpend so a credit
  // never re-fires threshold alerts.
  private async _trackInAccumulator(data: {
    organizationId?: string;
    provider: string;
    scope: string;
    costUsd: number;
  }): Promise<void> {
    await this._ensureAccum();

    const seq = this._sequenceNumber++;
    try {
      this._spendAccum!.globalMonthly += data.costUsd;
      this._spendAccum!.globalDaily += data.costUsd;

      if (data.organizationId) {
        if (
          this._spendAccum!.orgMonthly.size >= this.MAX_ORG_MAP_SIZE &&
          !this._spendAccum!.orgMonthly.has(data.organizationId)
        ) {
          this._logger.warn(
            `BudgetService: org map size (${this.MAX_ORG_MAP_SIZE}) exceeded, skipping tracking for org ${data.organizationId}`,
          );
        } else {
          this._spendAccum!.orgMonthly.set(
            data.organizationId,
            (this._spendAccum!.orgMonthly.get(data.organizationId) ?? 0) + data.costUsd,
          );
          this._spendAccum!.orgDaily.set(
            data.organizationId,
            (this._spendAccum!.orgDaily.get(data.organizationId) ?? 0) + data.costUsd,
          );
        }
      }

      const scopeKey = `${data.organizationId ?? '__global'}::${data.scope}`;
      if (
        this._spendAccum!.scopeMonthly.size >= this.MAX_ORG_MAP_SIZE &&
        !this._spendAccum!.scopeMonthly.has(scopeKey)
      ) {
        this._logger.warn(
          `BudgetService: scope map size (${this.MAX_ORG_MAP_SIZE}) exceeded, skipping tracking for scope ${scopeKey}`,
        );
      } else {
        this._spendAccum!.scopeMonthly.set(
          scopeKey,
          (this._spendAccum!.scopeMonthly.get(scopeKey) ?? 0) + data.costUsd,
        );
        this._spendAccum!.scopeDaily.set(
          scopeKey,
          (this._spendAccum!.scopeDaily.get(scopeKey) ?? 0) + data.costUsd,
        );
      }

      if (data.organizationId) {
        const providerKey = `${data.organizationId}::${data.provider}`;
        if (
          this._spendAccum!.providerMonthly.size >= this.MAX_PROVIDER_MAP_SIZE &&
          !this._spendAccum!.providerMonthly.has(providerKey)
        ) {
          this._logger.warn(
            `BudgetService: provider map size (${this.MAX_PROVIDER_MAP_SIZE}) exceeded, skipping tracking for provider ${providerKey}`,
          );
        } else {
          this._spendAccum!.providerMonthly.set(
            providerKey,
            (this._spendAccum!.providerMonthly.get(providerKey) ?? 0) + data.costUsd,
          );
          this._spendAccum!.providerDaily.set(
            providerKey,
            (this._spendAccum!.providerDaily.get(providerKey) ?? 0) + data.costUsd,
          );
        }
      }
    } finally {
      if (seq !== this._sequenceNumber - 1) {
        this._logger.warn('Concurrent modification detected on _spendAccum');
      }
    }
  }

  /**
   * Compensate a spend row that should not stand — e.g. an async media job the
   * provider accepted and then failed, or that timed out. Writes a negative
   * `AISpendLog` row so every DB aggregate (org budget, provider cap, usage
   * report) nets to zero, and decrements the in-process accumulator.
   *
   * The reversal is keyed to the charge row (`chargeId`) rather than to a job
   * estimate: rows written outside the charge funnels (caption/slide pipelines)
   * leave the ledger untouched when they fail, and a
   * charge whose write was swallowed is not credited either. The refund copies
   * the charge row's amount, provider, model and scope, so it can never hand
   * back more headroom than was actually spent.
   *
   * `idempotencyKey` becomes the refund row's primary key: a webhook replay or
   * sweep re-run collides with the existing credit (P2002) and is a no-op, so a
   * job can only ever be reversed once.
   */
  async creditSpend(data: {
    organizationId: string;
    chargeId: string;
    idempotencyKey: string;
  }): Promise<boolean> {
    let refund: {
      id: string;
      organizationId: string;
      userId?: string;
      provider: string;
      model: string;
      scope: string;
      inputTokens: number;
      outputTokens: number;
      costUsd: number;
      createdAt: Date;
    } | null = null;

    try {
      await this._transaction.model.$transaction(async (tx: any) => {
        await this._lockOrganization(tx, data.organizationId);
        const charge = await tx.aISpendLog.findUnique({ where: { id: data.chargeId } });
        // No charge row for this job (never charged, or the write failed) — a
        // refund would be free budget headroom the org never spent.
        if (!charge || charge.organizationId !== data.organizationId) return;
        if (!(charge.costUsd > 0)) return;

        refund = {
          id: data.idempotencyKey,
          organizationId: data.organizationId,
          userId: charge.userId ?? undefined,
          provider: charge.provider,
          model: charge.model,
          scope: charge.scope,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: -charge.costUsd,
          // Date the refund to the charge so it nets out inside the same daily
          // and monthly windows. A timeout refund always lands on a later day,
          // and a refund dated "now" would free headroom in a window it was
          // never charged to while the charged window keeps the debit.
          createdAt: charge.createdAt,
        };
        await tx.aISpendLog.create({ data: refund });
      });
    } catch (err) {
      if ((err as { code?: string })?.code === 'P2002') return false;
      throw err;
    }

    if (!refund) return false;
    await this._trackInAccumulator(refund);
    return true;
  }

  async recordSpend(data: {
    id?: string;
    organizationId?: string;
    userId?: string;
    provider: string;
    model: string;
    scope: string;
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
    /**
     * Caller estimate used only when `costUsd` is 0 and the pricing engine has
     * no entry for the provider/model (e.g. a newly released or unpriced model).
     */
    fallbackCostUsd?: number;
    reservationId?: string;
  }): Promise<void> {
    const { reservationId, fallbackCostUsd, ...unresolved } = data;
    const resolvedCostUsd = await this._resolveCost(unresolved);
    const costUsd =
      resolvedCostUsd === 0 && fallbackCostUsd && fallbackCostUsd > 0
        ? fallbackCostUsd
        : resolvedCostUsd;
    const spend = {
      ...unresolved,
      reservationId,
      costUsd,
    };
    await this._persistSpend(spend);
    data = spend;

    await this._trackInAccumulator(data);

    const caps = await this._getCaps();
    const threshold = caps.alertThresholdPct ?? this.DEFAULT_ALERT_THRESHOLD;

    const thresholdPct = this._spendAccum!.globalMonthly / (caps.monthlyCap || 1);

    if (caps.monthlyCap && this._spendAccum!.globalMonthly >= caps.monthlyCap * threshold) {
      const alertKey = `global:monthly:${this._alertMonth()}`;
      if (await this._claimAlert(alertKey, this._alertMonthEnd())) {
        this._logger.warn(
          `Budget alert: ${((this._spendAccum!.globalMonthly / caps.monthlyCap) * 100).toFixed(0)}% of global monthly cap ($${caps.monthlyCap}) used`,
        );
        if (data.organizationId) {
          try {
            await this._notificationService.notifyBudgetThreshold(data.organizationId, data.scope, thresholdPct * 100);
          } catch {}
        }
      }
    }

    const orgCaps = data.organizationId ? await this._getOrgCaps(data.organizationId) : null;
    if (data.organizationId) {
      // Use the org's own alert threshold when set, else the global one. The DTO
      // enforces 0–1 now; keep normalizing a legacy percent-style value (80).
      const rawOrgThreshold = orgCaps?.alertThresholdPct ?? threshold;
      const orgThreshold =
        rawOrgThreshold > 1 ? rawOrgThreshold / 100 : rawOrgThreshold;
      const orgMonthly = this._spendAccum!.orgMonthly.get(data.organizationId) ?? 0;
      if (orgCaps?.monthlyCap && orgMonthly >= orgCaps.monthlyCap * orgThreshold) {
        const alertKey = `${data.organizationId}:monthly:${this._alertMonth()}`;
        if (await this._claimAlert(alertKey, this._alertMonthEnd())) {
          this._logger.warn(
            `Budget alert: Org ${data.organizationId} at ${((orgMonthly / orgCaps.monthlyCap) * 100).toFixed(0)}% of monthly cap`,
          );
          try {
            await this._notificationService.notifyBudgetThreshold(data.organizationId, data.scope, (orgMonthly / orgCaps.monthlyCap) * 100);
          } catch {}
        }
      }
    }

    // Provider-scoped threshold alerts (monthly at threshold, daily at 100%).
    if (data.organizationId && data.provider) {
      const providerCaps = await this._getProviderCaps(data.organizationId, data.provider);
      if (providerCaps) {
        const providerKey = `${data.organizationId}::${data.provider}`;
        const providerThreshold =
          (providerCaps.alertThresholdPct ?? threshold) > 1
            ? (providerCaps.alertThresholdPct ?? threshold) / 100
            : (providerCaps.alertThresholdPct ?? threshold);
        const providerMonthly = this._spendAccum!.providerMonthly.get(providerKey) ?? 0;

        if (
          providerCaps.monthlyCap &&
          providerMonthly >= providerCaps.monthlyCap * providerThreshold
        ) {
          const alertKey = `${data.organizationId}:${data.provider}:monthly:${this._alertMonth()}`;
          if (await this._claimAlert(alertKey, this._alertMonthEnd())) {
            const pct = (providerMonthly / providerCaps.monthlyCap) * 100;
            this._logger.warn(
              `Budget alert: Org ${data.organizationId} provider ${data.provider} at ${pct.toFixed(0)}% of monthly cap`,
            );
            try {
              await this._notificationService.notifyBudgetThreshold(
                data.organizationId,
                data.scope,
                pct,
                data.provider,
              );
            } catch {}
          }
        }

        const providerDaily = this._spendAccum!.providerDaily.get(providerKey) ?? 0;
        if (providerCaps.dailyCap && providerDaily >= providerCaps.dailyCap) {
          const alertKey = `${data.organizationId}:${data.provider}:daily:${this._alertDay()}`;
          if (await this._claimAlert(alertKey, this._alertDayEnd())) {
            this._logger.warn(
              `Daily cap of $${providerCaps.dailyCap} exceeded for org ${data.organizationId} provider ${data.provider} ($${providerDaily.toFixed(4)})`,
            );
            try {
              await this._notificationService.notifyBudgetThreshold(
                data.organizationId,
                'daily_cap',
                100,
                data.provider,
              );
            } catch {}
          }
        }
      }
    }

    if (caps.dailyCap && this._spendAccum!.globalDaily >= caps.dailyCap) {
      const alertKey = `global:daily:${this._alertDay()}`;
      if (await this._claimAlert(alertKey, this._alertDayEnd())) {
        this._logger.warn(
          `Daily cap of $${caps.dailyCap} exceeded ($${this._spendAccum!.globalDaily.toFixed(4)})`,
        );
        if (data.organizationId) {
          try {
            await this._notificationService.notifyBudgetThreshold(data.organizationId, 'daily_cap', 100);
          } catch {}
        }
      }
    }

    if (data.organizationId) {
      const orgDaily = this._spendAccum!.orgDaily.get(data.organizationId) ?? 0;
      if (orgCaps?.dailyCap && orgDaily >= orgCaps.dailyCap) {
        const alertKey = `${data.organizationId}:daily:${this._alertDay()}`;
        if (await this._claimAlert(alertKey, this._alertDayEnd())) {
          this._logger.warn(
            `Daily cap of $${orgCaps.dailyCap} exceeded for org ${data.organizationId} ($${orgDaily.toFixed(4)})`,
          );
          try {
            await this._notificationService.notifyBudgetThreshold(data.organizationId, 'daily_cap', 100);
          } catch {}
        }
      }
    }
  }

}
