/**
 * Pre-parse half of the agent-mesh env shim — see `agent-mesh-env.shim.ts`
 * for the full story. This module must evaluate BEFORE any
 * `@reaatech/agent-mesh*` import: it neutralizes unrelated env values the
 * package's strict schema would reject and stashes the originals so the shim
 * can restore them after the one-time env validation runs.
 *
 * `@reaatech/agent-mesh` v2 no longer parses `process.env` at import time and
 * no longer calls `process.exit(1)`: `env` is a lazy proxy that validates the
 * whole environment on first property access and throws on failure. That is
 * not enough to drop this shim, because the packages Postmill imports next
 * (`@reaatech/agent-mesh-utils` via the router, `@reaatech/agent-mesh-observability`)
 * dereference `env` at module top level, so the first import still validates
 * ALL of `process.env`. Generic deployment values (`HOST=0.0.0.0`,
 * `LOG_LEVEL=verbose`, `NODE_ENV=staging`, a malformed `PORT` /
 * `OTEL_EXPORTER_OTLP_ENDPOINT`, non-exact boolean flags, empty optional
 * strings) would crash backend boot on import without this stash.
 *
 * The package's own LLM classifier, standalone HTTP gateway and Firestore
 * session store are never used by Postmill (the in-process transport replaces
 * them; AI Designer sessions live in Prisma), so neutralizing these values
 * changes nothing about Postmill behaviour.
 *
 * Version-pinned against the installed package. Bump this comment and the
 * `watchedEnvKeys` list when `@reaatech/agent-mesh` is upgraded.
 */
// v2.0.0

// P4.1: Honor the Postmill env name by mapping it to the package's
// `AGENT_REGISTRY_DIR` before the package import. The override intentionally
// persists in `process.env` so later mesh reads (e.g. `loadRegistry()`) see it.
if (process.env.AI_DESIGNER_AGENT_REGISTRY && !process.env.AGENT_REGISTRY_DIR) {
  process.env.AGENT_REGISTRY_DIR = process.env.AI_DESIGNER_AGENT_REGISTRY;
}

/**
 * Stash unrelated env values the package's strict schema would reject.
 * `loadEnv()` parses ALL of `process.env` on first access and throws on any
 * failure, so a generic var set for other tooling (`LOG_LEVEL=verbose`,
 * `NODE_ENV=staging`, `HOST=0.0.0.0`, a malformed `PORT`) would crash-loop
 * the backend at boot. The shim restores these synchronously right after it
 * forces the package's lazy env cache to populate — no other module ever
 * evaluates with the stashed vars deleted.
 */
export const stashedEnv: Array<[string, string]> = [];

const numericInRange = (min: number, max?: number) => (value: string) => {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    return false;
  }
  if (n < min) {
    return false;
  }
  if (max !== undefined && n > max) {
    return false;
  }
  return true;
};

const isExactBoolean = (value: string) =>
  value === 'true' || value === 'false';

const isLoopbackHost = (value: string) => {
  const host = value.toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '::1' || /^127\./.test(host);
};

const neutralize = (key: string, ok: (value: string) => boolean) => {
  const value = process.env[key];
  if (value !== undefined && !ok(value)) {
    stashedEnv.push([key, value]);
    delete process.env[key];
  }
};

// Every constrained key from `@reaatech/agent-mesh` `EnvironmentSchema`.
// Optional/default string keys (e.g. `GOOGLE_CLOUD_REGION`) accept any string,
// so they do not need a neutralizer, but they MUST be listed here so the
// tripwire spec fails on package upgrades that add new constrained keys.
export const watchedEnvKeys: string[] = [
  'PORT',
  'NODE_ENV',
  'HOST',
  'ALLOW_REMOTE_ACCESS',
  'ALLOWED_HOSTS',
  'ALLOWED_ORIGINS',
  'PUBLIC_BASE_URL',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_REGION',
  'FIRESTORE_DATABASE',
  'VERTEX_AI_LOCATION',
  'VERTEX_AI_MODEL',
  'API_KEY',
  'API_KEY_SECRET_NAME',
  'SLACK_BOT_TOKEN',
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'LOG_LEVEL',
  'CIRCUIT_BREAKER_FAILURE_THRESHOLD',
  'CIRCUIT_BREAKER_RESET_TIMEOUT_MS',
  'CIRCUIT_BREAKER_HALF_OPEN_MAX_CALLS',
  'CIRCUIT_BREAKER_HALF_OPEN_TIMEOUT_MS',
  'CB_SYNC_INTERVAL_MS',
  'CB_LEADER_LEASE_MS',
  'CB_LEADER_RENEWAL_MS',
  'SESSION_TTL_MINUTES',
  'SESSION_MAX_TURNS',
  'RATE_LIMIT_WINDOW_MS',
  'RATE_LIMIT_MAX_REQUESTS',
  'AGENT_REGISTRY_DIR',
  'MCP_REQUEST_TIMEOUT_MS',
  'MCP_MAX_RETRIES',
  'ENABLE_SESSION_BYPASS',
  'ENABLE_CLARIFICATION',
  'ENABLE_CIRCUIT_BREAKER',
  'ENABLE_RATE_LIMITING',
];

neutralize('NODE_ENV', (v) =>
  ['development', 'production', 'test'].includes(v)
);
neutralize('LOG_LEVEL', (v) =>
  ['debug', 'info', 'warn', 'error'].includes(v)
);
neutralize('PORT', numericInRange(1, 65535));
// agent-mesh's own standalone listener/gateway is unused by Postmill; keep
// the package's default loopback host when a deployment sets HOST=0.0.0.0.
neutralize('HOST', isLoopbackHost);
neutralize('ALLOW_REMOTE_ACCESS', isExactBoolean);
neutralize('PUBLIC_BASE_URL', (v) => {
  try {
    new URL(v);
    return true;
  } catch {
    return false;
  }
});
neutralize('OTEL_EXPORTER_OTLP_ENDPOINT', (v) => {
  try {
    new URL(v);
    return true;
  } catch {
    return false;
  }
});

// v2 made these optional strings, but an empty value still fails `.min(1)`.
neutralize('GOOGLE_CLOUD_PROJECT', (v) => v.length > 0);
neutralize('API_KEY', (v) => v.length > 0);

neutralize('CIRCUIT_BREAKER_FAILURE_THRESHOLD', numericInRange(1));
neutralize('CIRCUIT_BREAKER_RESET_TIMEOUT_MS', numericInRange(1000));
neutralize('CIRCUIT_BREAKER_HALF_OPEN_MAX_CALLS', numericInRange(1));
neutralize('CIRCUIT_BREAKER_HALF_OPEN_TIMEOUT_MS', numericInRange(1000));
neutralize('CB_SYNC_INTERVAL_MS', numericInRange(1000));
neutralize('CB_LEADER_LEASE_MS', numericInRange(1000));
neutralize('CB_LEADER_RENEWAL_MS', numericInRange(1000));
neutralize('SESSION_TTL_MINUTES', numericInRange(1, 1440));
neutralize('SESSION_MAX_TURNS', numericInRange(1, 1000));
neutralize('RATE_LIMIT_WINDOW_MS', numericInRange(1000));
neutralize('RATE_LIMIT_MAX_REQUESTS', numericInRange(1));
neutralize('MCP_REQUEST_TIMEOUT_MS', numericInRange(1000));

// P4.2: `MCP_MAX_RETRIES` is capped at 5 by the schema. Stash the real value
// and use an in-range placeholder so it still parses, then restore it.
{
  const key = 'MCP_MAX_RETRIES';
  const value = process.env[key];
  if (value !== undefined) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) {
      stashedEnv.push([key, value]);
      delete process.env[key];
    } else if (n > 5) {
      stashedEnv.push([key, value]);
      process.env[key] = '5';
    }
  }
}

// v2 switched from `z.coerce.boolean()` (any string accepted) to exact
// "true"/"false" strings. Preserve in-range values (the package breaker is
// now tenant+agent scoped, so ENABLE_CIRCUIT_BREAKER is honoured) and
// neutralize legacy/ambiguous values to the schema default.
for (const key of [
  'ENABLE_SESSION_BYPASS',
  'ENABLE_CLARIFICATION',
  'ENABLE_CIRCUIT_BREAKER',
  'ENABLE_RATE_LIMITING',
]) {
  neutralize(key, isExactBoolean);
}
