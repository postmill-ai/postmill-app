import { randomUUID } from 'crypto';
import { ioRedis } from './redis.service';

// Distributed lock for `@Cron` jobs that must run once per cluster (not once
// per replica) and multi-step mutations. `SET key val NX EX ttl` is atomic: only
// the first replica to write the key gets 'OK'; everyone else gets null until
// the TTL elapses. Locks do not renew themselves — callers with work that can
// outlast the TTL call `renewLock` and fence completion on its ownership check,
// or size the TTL longer than the job's worst-case runtime.
//
// On MockRedis / no real Redis (no `REDIS_URL`) we are single-instance dev, so always grant
// the lock — the MockRedis stub ignores the NX/EX args anyway.
export async function acquireLockWithOwner(key: string, ttlSec: number): Promise<string | null> {
  const token = randomUUID();
  if (!process.env.REDIS_URL) return token;
  const result = await ioRedis.set(key, token, 'EX', ttlSec, 'NX');
  return result === 'OK' ? token : null;
}

// Compare-and-delete in one atomic Redis step so a lock that expired and was
// re-acquired by another owner between a GET and a DEL is never released by the
// stale owner.
const RELEASE_LOCK_SCRIPT =
  "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end";

export async function releaseLock(key: string, token: string): Promise<void> {
  if (!process.env.REDIS_URL) return;
  await ioRedis.eval(RELEASE_LOCK_SCRIPT, 1, key, token);
}

// Compare-and-expire in one atomic Redis step. A stale owner that paused past
// the TTL must not extend (or resurrect) the lock now owned by someone else;
// the caller treats `false` as lost ownership and fences its completion.
const RENEW_LOCK_SCRIPT =
  "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('EXPIRE', KEYS[1], ARGV[2]) else return 0 end";

export async function renewLock(key: string, token: string, ttlSec: number): Promise<boolean> {
  if (!process.env.REDIS_URL) return true;
  const result = await ioRedis.eval(RENEW_LOCK_SCRIPT, 1, key, token, ttlSec);
  return result === 1;
}

export async function acquireLock(key: string, ttlSec: number): Promise<boolean> {
  return !!(await acquireLockWithOwner(key, ttlSec));
}
