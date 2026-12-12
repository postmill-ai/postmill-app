import { Injectable, Optional } from '@nestjs/common';

/**
 * Production circuit-breaker for AI provider calls (§7 / §12 #8).
 *
 * The plan deferred this to a not-yet-published `@reaatech` circuit-breaker package
 * and used a bare retry/timeout wrapper as the interim. This is the real in-repo
 * implementation so nothing is deferred: a per-provider state machine
 *
 *   CLOSED ──(failureThreshold consecutive failures)──▶ OPEN
 *   OPEN ──(cooldownMs elapsed)──▶ HALF_OPEN
 *   HALF_OPEN ──(success)──▶ CLOSED   |   HALF_OPEN ──(failure)──▶ OPEN
 *
 * While a provider's breaker is OPEN the facade skips the primary call and goes
 * straight to the configured fallback provider (or fails fast), so a dead provider
 * stops eating latency/quota on every request. Purely in-memory and process-local —
 * consistent with the ~60s settings TTL model (§3.2.1); no new infra required.
 *
 * State is keyed by the caller. AI callers MUST key by organization + provider
 * (`circuitBreakerKey`) — a provider id alone is process-wide, so one org's dead
 * BYOK credential would pause the provider for every other org.
 */
export type CircuitState = 'closed' | 'open' | 'half-open';

/**
 * Scope a breaker to one organization's credential for one provider. AI providers
 * are BYOK: the same provider id can be healthy for org B while org A's key is
 * revoked, so a provider-only key leaks one tenant's failures into every tenant.
 */
export function circuitBreakerKey(orgId: string | undefined, providerId: string): string {
  return `${orgId ?? 'global'}::${providerId}`;
}

export interface CircuitBreakerOptions {
  failureThreshold: number; // consecutive failures before opening
  cooldownMs: number; // time OPEN before allowing a HALF_OPEN probe
}

interface CircuitRecord {
  state: CircuitState;
  consecutiveFailures: number;
  openedAt: number | null;
}

const DEFAULT_OPTIONS: CircuitBreakerOptions = {
  failureThreshold: 5,
  cooldownMs: 30_000,
};

// Keys are per organization × provider, so the map can grow with every org that
// ever makes an AI call. Bound it: dropping the oldest record starts that key
// closed again, which fails open.
const MAX_RECORDS = 10_000;

@Injectable()
export class CircuitBreakerService {
  private _records = new Map<string, CircuitRecord>();

  // @Optional so Nest can instantiate this as a provider — `CircuitBreakerOptions` is an
  // interface (no DI token), so without @Optional the container would fail to resolve it.
  constructor(@Optional() private _options: CircuitBreakerOptions = DEFAULT_OPTIONS) {}

  /**
   * May a call to this provider be attempted right now? Transitions OPEN→HALF_OPEN
   * once the cooldown has elapsed (allowing a single probe).
   */
  canAttempt(providerId: string): boolean {
    const r = this._records.get(providerId);
    if (!r || r.state === 'closed') return true;
    if (r.state === 'half-open') return true;
    // OPEN: allow a probe once the cooldown has elapsed
    if (r.openedAt !== null && Date.now() - r.openedAt >= this._options.cooldownMs) {
      r.state = 'half-open';
      return true;
    }
    return false;
  }

  recordSuccess(providerId: string): void {
    // A missing record already reads as closed with zero failures, so forgetting
    // it is equivalent — and keeps the per-org × provider map from growing on
    // every successful call.
    this._records.delete(providerId);
  }

  recordFailure(providerId: string): void {
    const r = this._getOrCreate(providerId);
    if (r.state === 'half-open') {
      // probe failed — re-open immediately
      r.state = 'open';
      r.openedAt = Date.now();
      return;
    }
    r.consecutiveFailures++;
    if (r.consecutiveFailures >= this._options.failureThreshold) {
      r.state = 'open';
      r.openedAt = Date.now();
    }
  }

  getState(providerId: string): CircuitState {
    return this._records.get(providerId)?.state ?? 'closed';
  }

  private _getOrCreate(providerId: string): CircuitRecord {
    let r = this._records.get(providerId);
    if (!r) {
      if (this._records.size >= MAX_RECORDS) {
        const oldestKey = this._records.keys().next().value;
        if (oldestKey !== undefined) {
          this._records.delete(oldestKey);
        }
      }
      r = { state: 'closed', consecutiveFailures: 0, openedAt: null };
      this._records.set(providerId, r);
    }
    return r;
  }
}
