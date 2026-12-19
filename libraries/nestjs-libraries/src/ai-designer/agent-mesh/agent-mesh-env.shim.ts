/**
 * Bounds the `@reaatech/agent-mesh*` strict environment validation in a
 * zero-exposure window.
 *
 * `v2.0.0` removed the import-time `loadEnv()` / `process.exit(1)`: `env` is
 * now a lazy proxy that validates all of `process.env` on first property
 * access and throws on failure. The packages Postmill imports right after
 * core still dereference `env` at module load (`@reaatech/agent-mesh-utils`
 * and `@reaatech/agent-mesh-observability` via the router), so the first
 * import still validates the whole environment. This shim therefore:
 *
 *   1. `agent-mesh-env.stash.ts` neutralizes unrelated generic env values the
 *      strict schema would reject (e.g. `HOST=0.0.0.0`, `LOG_LEVEL=verbose`,
 *      `NODE_ENV=staging`, a malformed `PORT`). It also maps
 *      `AI_DESIGNER_AGENT_REGISTRY` to `AGENT_REGISTRY_DIR`.
 *   2. `import '@reaatech/agent-mesh'` loads the core without touching env,
 *      then we read `env.PORT` to force the lazy validation/cache while the
 *      neutralized values are in place.
 *   3. The loop below restores the stashed values synchronously, before this
 *      module finishes evaluating — so no other module can observe the
 *      neutralized env.
 *
 * This module MUST be the first import in every file that imports an
 * `@reaatech/agent-mesh*` package; both TypeScript's CommonJS output and ESM
 * preserve the import order.
 *
 * Remaining deferred remediation items (not addressed here):
 * - Redis-backed conductor mutex: the current single-instance design is
 *   intentionally documented.
 * - `getNextSeq` INCR/EXPIRE two-step is self-limiting; no action taken.
 */
import { stashedEnv } from './agent-mesh-env.stash';
import { env } from '@reaatech/agent-mesh';

// Force the lazy env proxy to validate and cache the neutralized environment
// before any transitive package reads it.
let validationError: unknown;
try {
  void env.PORT;
} catch (err) {
  validationError = err;
}

for (const [key, value] of stashedEnv) {
  process.env[key] = value;
}
stashedEnv.length = 0;

if (validationError) {
  throw validationError;
}

export {};
