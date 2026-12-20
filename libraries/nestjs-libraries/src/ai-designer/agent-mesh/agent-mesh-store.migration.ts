import type { Redis } from 'ioredis';

/**
 * Upstream `@reaatech/agent-mesh-redis@0.3.0` moved session and active-user
 * keys into a principal/tenant namespace:
 *
 *   old: `<prefix>session:<id>` / `<prefix>user:<userId>:active`
 *   new: `<prefix>tenant:<tenant>:principal:<principal>:session:<id>`
 *        `<prefix>tenant:<tenant>:principal:<principal>:user:<userId>:active`
 *
 * Unscoped legacy keys are no longer read by the new store. This one-time,
 * idempotent migration copies them into the new namespace (preserving TTLs)
 * before the new readers take traffic. Legacy keys are intentionally left in
 * place so they expire on their own — a rolling deploy with old pods still
 * serving can keep reading them, and no data is deleted.
 *
 * Owners are taken from the legacy record's own `principal_id` / `tenant_id`
 * or `metadata.orgId` / `metadata.userId` when present; records predating
 * ownership fall back to `default/default`, matching upstream's Postgres
 * backfill.
 */
export interface LegacyRedisMigrationResult {
  migratedSessions: number;
  migratedActivePointers: number;
  skipped: number;
}

interface SessionOwner {
  principalId: string;
  tenantId: string;
}

const DEFAULT_OWNER: SessionOwner = {
  principalId: 'default',
  tenantId: 'default',
};

const keyPart = (value: string) => encodeURIComponent(value);

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function ownerFromRecord(record: Record<string, unknown>): SessionOwner {
  const metadata =
    record.metadata &&
    typeof record.metadata === 'object' &&
    !Array.isArray(record.metadata)
      ? (record.metadata as Record<string, unknown>)
      : undefined;
  return {
    principalId:
      nonEmptyString(record.principal_id) ??
      nonEmptyString(metadata?.userId) ??
      DEFAULT_OWNER.principalId,
    tenantId:
      nonEmptyString(record.tenant_id) ??
      nonEmptyString(metadata?.orgId) ??
      DEFAULT_OWNER.tenantId,
  };
}

function sessionKey(prefix: string, id: string, owner: SessionOwner): string {
  return `${prefix}tenant:${keyPart(owner.tenantId)}:principal:${keyPart(
    owner.principalId
  )}:session:${keyPart(id)}`;
}

function userActiveKey(
  prefix: string,
  userId: string,
  owner: SessionOwner
): string {
  return `${prefix}tenant:${keyPart(owner.tenantId)}:principal:${keyPart(
    owner.principalId
  )}:user:${keyPart(userId)}:active`;
}

async function scanKeys(redis: Redis, pattern: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor = '0';
  do {
    const [next, batch] = await redis.scan(
      cursor,
      'MATCH',
      pattern,
      'COUNT',
      100
    );
    cursor = next;
    if (batch.length > 0) {
      keys.push(...batch);
    }
  } while (cursor !== '0');
  return keys;
}

async function setIfAbsent(
  redis: Redis,
  key: string,
  value: string,
  pttl: number
): Promise<boolean> {
  if (pttl > 0) {
    const result = await redis.set(key, value, 'PX', pttl, 'NX');
    return result === 'OK';
  }
  if (pttl === -1) {
    const result = await redis.set(key, value, 'NX');
    return result === 'OK';
  }
  // -2: key expired between scan and read.
  return false;
}

export async function migrateLegacyRedisSessionKeys(
  redis: Redis,
  opts: {
    keyPrefix?: string;
    warn?: (message: string) => void;
  } = {}
): Promise<LegacyRedisMigrationResult> {
  const prefix = opts.keyPrefix ?? 'am:';
  const legacySessionPrefix = `${prefix}session:`;
  const legacyUserPrefix = `${prefix}user:`;
  const legacyActiveSuffix = ':active';

  const result: LegacyRedisMigrationResult = {
    migratedSessions: 0,
    migratedActivePointers: 0,
    skipped: 0,
  };
  const ownerBySessionId = new Map<string, SessionOwner>();

  const legacySessionKeys = await scanKeys(
    redis,
    `${legacySessionPrefix}*`
  );
  for (const key of legacySessionKeys) {
    const raw = await redis.get(key);
    if (raw === null) {
      result.skipped += 1;
      continue;
    }
    let record: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('session payload is not an object');
      }
      record = parsed as Record<string, unknown>;
    } catch (err) {
      result.skipped += 1;
      opts.warn?.(
        `Legacy Redis agent-mesh session migration skipped ${key}: ${
          (err as Error).message
        }`
      );
      continue;
    }

    const sessionId =
      nonEmptyString(record.session_id) ??
      key.slice(legacySessionPrefix.length);
    if (!sessionId) {
      result.skipped += 1;
      continue;
    }
    const owner = ownerFromRecord(record);
    ownerBySessionId.set(sessionId, owner);

    const pttl = await redis.pttl(key);
    const nextRecord = JSON.stringify({
      ...record,
      principal_id: owner.principalId,
      tenant_id: owner.tenantId,
    });
    const wrote = await setIfAbsent(
      redis,
      sessionKey(prefix, sessionId, owner),
      nextRecord,
      pttl
    );
    if (wrote) {
      result.migratedSessions += 1;
    } else {
      result.skipped += 1;
    }
  }

  const legacyUserKeys = await scanKeys(
    redis,
    `${legacyUserPrefix}*${legacyActiveSuffix}`
  );
  for (const key of legacyUserKeys) {
    if (
      !key.startsWith(legacyUserPrefix) ||
      !key.endsWith(legacyActiveSuffix)
    ) {
      continue;
    }
    const userId = key.slice(
      legacyUserPrefix.length,
      key.length - legacyActiveSuffix.length
    );
    const sessionId = await redis.get(key);
    if (!userId || !sessionId) {
      result.skipped += 1;
      continue;
    }
    const owner = ownerBySessionId.get(sessionId);
    if (!owner) {
      // Pointer's session expired or could not be parsed — don't create a
      // dangling namespaced pointer.
      result.skipped += 1;
      continue;
    }
    const pttl = await redis.pttl(key);
    const wrote = await setIfAbsent(
      redis,
      userActiveKey(prefix, userId, owner),
      sessionId,
      pttl
    );
    if (wrote) {
      result.migratedActivePointers += 1;
    } else {
      result.skipped += 1;
    }
  }

  return result;
}
