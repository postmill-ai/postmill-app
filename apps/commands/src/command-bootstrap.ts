import { DATABASE_SEED_ON_INIT_DISABLE_FLAG } from '@postmill-ai/nestjs-libraries/database/prisma/database-seed-on-init';

export const configureCommandBootstrap = () => {
  process.env[DATABASE_SEED_ON_INIT_DISABLE_FLAG] = '1';
};

/**
 * Apply the command bootstrap before any Nest context is created, so the
 * shared `RBAC_SEED_ON_INIT` provider sees the suppression flag.
 */
export const createCommandApplicationContext = async <T>(
  createContext: () => Promise<T>,
): Promise<T> => {
  configureCommandBootstrap();
  return createContext();
};
