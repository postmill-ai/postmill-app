export const DATABASE_SEED_ON_INIT_DISABLE_FLAG = 'POSTMILL_DISABLE_DATABASE_SEED_ON_INIT';

export const shouldRunDatabaseSeedOnInit = (env: NodeJS.ProcessEnv = process.env) =>
  env[DATABASE_SEED_ON_INIT_DISABLE_FLAG] !== '1';

interface DatabaseSeedOnInitDependencies {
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
