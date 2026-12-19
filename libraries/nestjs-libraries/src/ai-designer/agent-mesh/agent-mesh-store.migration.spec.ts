import { describe, expect, it } from 'vitest';
import { migrateLegacyRedisSessionKeys } from './agent-mesh-store.migration';

type Entry = { value: string; expiresAt?: number };

class FakeRedis {
  readonly entries = new Map<string, Entry>();

  seed(key: string, value: string, pttl?: number) {
    this.entries.set(key, {
      value,
      expiresAt: pttl && pttl > 0 ? Date.now() + pttl : undefined,
    });
  }

  private live(key: string): Entry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }

  async scan(
    _cursor: string,
    _match: string,
    pattern: string,
    _count: string,
    _n: number
  ): Promise<[string, string[]]> {
    const regex = new RegExp(
      '^' +
        pattern
          .split('*')
          .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
          .join('.*') +
        '$'
    );
    const keys = [...this.entries.keys()].filter((k) => {
      this.live(k);
      return regex.test(k);
    });
    return ['0', keys];
  }

  async get(key: string): Promise<string | null> {
    return this.live(key)?.value ?? null;
  }

  async pttl(key: string): Promise<number> {
    const entry = this.live(key);
    if (!entry) return -2;
    if (entry.expiresAt === undefined) return -1;
    return Math.max(1, entry.expiresAt - Date.now());
  }

  async set(
    key: string,
    value: string,
    ...args: Array<string | number>
  ): Promise<string | null> {
    if (args.includes('NX') && this.live(key)) {
      return null;
    }
    const pxIndex = args.indexOf('PX');
    const pttl = pxIndex >= 0 ? Number(args[pxIndex + 1]) : undefined;
    this.seed(key, value, pttl);
    return 'OK';
  }
}

describe('migrateLegacyRedisSessionKeys', () => {
  const prefix = 'ai-designer:mesh:';

  it('copies legacy session and active-user keys into the ownership namespace, preserving TTLs and legacy keys', async () => {
    const redis = new FakeRedis();
    const record = {
      session_id: 'session-1',
      user_id: 'user-1',
      status: 'active',
      ttl: new Date(Date.now() + 60_000).toISOString(),
      metadata: { orgId: 'org-1', userId: 'user-1' },
    };
    redis.seed(`${prefix}session:session-1`, JSON.stringify(record), 60_000);
    redis.seed(`${prefix}user:user-1:active`, 'session-1', 60_000);

    const result = await migrateLegacyRedisSessionKeys(redis as any, {
      keyPrefix: prefix,
    });

    expect(result).toEqual({
      migratedSessions: 1,
      migratedActivePointers: 1,
      skipped: 0,
    });
    const newSessionKey = `${prefix}tenant:org-1:principal:user-1:session:session-1`;
    const migratedRaw = await redis.get(newSessionKey);
    expect(migratedRaw).toBeTruthy();
    expect(JSON.parse(migratedRaw!)).toMatchObject({
      session_id: 'session-1',
      principal_id: 'user-1',
      tenant_id: 'org-1',
    });
    expect(await redis.pttl(newSessionKey)).toBeGreaterThan(0);
    expect(
      await redis.get(
        `${prefix}tenant:org-1:principal:user-1:user:user-1:active`
      )
    ).toBe('session-1');
    // Legacy keys remain for old readers during a rolling deploy.
    expect(await redis.get(`${prefix}session:session-1`)).toBeTruthy();
    expect(await redis.get(`${prefix}user:user-1:active`)).toBe('session-1');
  });

  it('falls back to default/default ownership for pre-ownership records', async () => {
    const redis = new FakeRedis();
    redis.seed(
      `${prefix}session:legacy`,
      JSON.stringify({
        session_id: 'legacy',
        user_id: 'user-1',
        status: 'active',
        ttl: new Date(Date.now() + 10_000).toISOString(),
      }),
      10_000
    );
    redis.seed(`${prefix}user:user-1:active`, 'legacy', 10_000);

    const result = await migrateLegacyRedisSessionKeys(redis as any, {
      keyPrefix: prefix,
    });

    expect(result.migratedSessions).toBe(1);
    expect(result.migratedActivePointers).toBe(1);
    expect(
      JSON.parse(
        (await redis.get(
          `${prefix}tenant:default:principal:default:session:legacy`
        ))!
      )
    ).toMatchObject({ principal_id: 'default', tenant_id: 'default' });
    expect(
      await redis.get(
        `${prefix}tenant:default:principal:default:user:user-1:active`
      )
    ).toBe('legacy');
  });

  it('is idempotent and does not overwrite an already-migrated key', async () => {
    const redis = new FakeRedis();
    redis.seed(
      `${prefix}session:session-1`,
      JSON.stringify({
        session_id: 'session-1',
        user_id: 'user-1',
        status: 'active',
        metadata: { orgId: 'org-1', userId: 'user-1' },
      }),
      -1
    );
    const result1 = await migrateLegacyRedisSessionKeys(redis as any, {
      keyPrefix: prefix,
    });
    expect(result1.migratedSessions).toBe(1);

    const newKey = `${prefix}tenant:org-1:principal:user-1:session:session-1`;
    await redis.set(newKey, '{"newer":true}');
    const result2 = await migrateLegacyRedisSessionKeys(redis as any, {
      keyPrefix: prefix,
    });
    expect(result2.migratedSessions).toBe(0);
    expect(await redis.get(newKey)).toBe('{"newer":true}');
  });

  it('skips malformed records and dangling active pointers', async () => {
    const redis = new FakeRedis();
    redis.seed(`${prefix}session:bad`, 'not-json', 10_000);
    redis.seed(`${prefix}user:user-1:active`, 'missing-session', 10_000);
    const warnings: string[] = [];

    const result = await migrateLegacyRedisSessionKeys(redis as any, {
      keyPrefix: prefix,
      warn: (message) => warnings.push(message),
    });

    expect(result.migratedSessions).toBe(0);
    expect(result.migratedActivePointers).toBe(0);
    expect(result.skipped).toBe(2);
    expect(warnings).toHaveLength(1);
  });
});
