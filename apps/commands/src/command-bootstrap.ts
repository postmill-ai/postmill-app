import { DATABASE_SEED_ON_INIT_DISABLE_FLAG } from '@postmill-ai/nestjs-libraries/database/prisma/database-seed-on-init';

export const configureCommandBootstrap = () => {
  process.env[DATABASE_SEED_ON_INIT_DISABLE_FLAG] = '1';
};
