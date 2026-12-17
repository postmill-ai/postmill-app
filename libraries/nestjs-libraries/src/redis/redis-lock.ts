import { randomUUID } from 'crypto';
import { ioRedis } from './redis.service';

// Single-shot distributed lock for `@Cron` jobs that must run once per cluster (not once
// per replica). `SET key val NX EX ttl` is atomic: only the first replica to write the key
// gets 'OK'; everyone else gets null until the TTL elapses. No renewal — sized for a single
// sweep, so pick a TTL longer than the job's worst-case runtime.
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

export async function acquireLock(key: string, ttlSec: number): Promise<boolean> {
  return !!(await acquireLockWithOwner(key, ttlSec));
}
