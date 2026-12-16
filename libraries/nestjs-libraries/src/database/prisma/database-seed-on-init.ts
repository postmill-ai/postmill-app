import { Logger } from '@nestjs/common';

export const DATABASE_SEED_ON_INIT_DISABLE_FLAG = 'POSTMILL_DISABLE_DATABASE_SEED_ON_INIT';

export const shouldRunDatabaseSeedOnInit = (env: NodeJS.ProcessEnv = process.env) =>
  env[DATABASE_SEED_ON_INIT_DISABLE_FLAG] !== '1';

export interface DatabaseSeedOnInitDependencies {
  rbac: { seed: () => Promise<void> };
  backfill: { backfill: () => Promise<void> };
  featured: { seed: () => Promise<void> };
  designTemplates: { seed: () => Promise<void> };
  /** Dev-only demo fixtures; must run after RBAC so the system roles exist. */
  demo?: { seed: () => Promise<void> };
  onError?: (step: string, error: unknown) => void;
}

const logStepError = (step: string, error: unknown) => {
  const msg = error instanceof Error ? error.message : String(error);
  new Logger('DatabaseModule').error(`Seed-on-init step "${step}" failed: ${msg}`);
};

/**
 * Runs the boot seed/backfill steps.
 *
 * RBAC goes first: the backfill's membership-role migration reads the system
 * roles this step seeds, and the demo fixtures resolve those roles when they
 * create memberships. The featured-provider and design-template seeders do
 * not depend on the backfill, so they run alongside it instead of behind it —
 * the File-size backfill issues one outbound HEAD request per zero-size file
 * (up to 30 s each), and awaiting it delayed both seeders by that whole loop.
 *
 * Every step is isolated: a failure is reported through `onError` and never
 * stops the other steps or the boot.
 */
export const runDatabaseSeedOnInit = async ({
  rbac,
  backfill,
  featured,
  designTemplates,
  demo,
  onError = logStepError,
}: DatabaseSeedOnInitDependencies): Promise<void> => {
  const runIsolated = async (step: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (error) {
      onError(step, error);
    }
  };

  await runIsolated('RBAC seed', () => rbac.seed());
  await Promise.all([
    runIsolated('backfill', () => backfill.backfill()),
    runIsolated('featured providers', () => featured.seed()),
    runIsolated('design templates', () => designTemplates.seed()),
    ...(demo ? [runIsolated('demo fixtures', () => demo.seed())] : []),
  ]);
};

/**
 * The `RBAC_SEED_ON_INIT` provider factory. Returns `false` without starting
 * any writes when the current process is a standalone command bootstrap.
 */
export const startDatabaseSeedOnInit = (
  dependencies: DatabaseSeedOnInitDependencies,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> | false => {
  if (!shouldRunDatabaseSeedOnInit(env)) return false;
  return runDatabaseSeedOnInit(dependencies).catch((e: unknown) => {
    const msg = e instanceof Error ? e.message : String(e);
    new Logger('DatabaseModule').error(`RBAC seed/backfill/featured/templates failed: ${msg}`);
  });
};
