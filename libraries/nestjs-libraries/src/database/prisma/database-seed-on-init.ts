import { Logger } from '@nestjs/common';

export const DATABASE_SEED_ON_INIT_DISABLE_FLAG = 'POSTMILL_DISABLE_DATABASE_SEED_ON_INIT';

export const shouldRunDatabaseSeedOnInit = (env: NodeJS.ProcessEnv = process.env) =>
  env[DATABASE_SEED_ON_INIT_DISABLE_FLAG] !== '1';

export interface DatabaseSeedOnInitDependencies {
  rbac: { seed: () => Promise<void> };
  backfill: { backfill: () => Promise<void> };
  featured: { seed: () => Promise<void> };
  designTemplates: { seed: () => Promise<void> };
}

export const runDatabaseSeedOnInit = async ({
  rbac,
  backfill,
  featured,
  designTemplates,
}: DatabaseSeedOnInitDependencies) => {
  await rbac.seed();
  await backfill.backfill();
  await featured.seed();
  await designTemplates.seed();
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
