import { afterEach, describe, expect, it } from 'vitest';
import { DATABASE_SEED_ON_INIT_DISABLE_FLAG, shouldRunDatabaseSeedOnInit } from '@postmill-ai/nestjs-libraries/database/prisma/database-seed-on-init';
import { configureCommandBootstrap } from './command-bootstrap';

const previous = process.env[DATABASE_SEED_ON_INIT_DISABLE_FLAG];

afterEach(() => {
  if (previous === undefined) delete process.env[DATABASE_SEED_ON_INIT_DISABLE_FLAG];
  else process.env[DATABASE_SEED_ON_INIT_DISABLE_FLAG] = previous;
});

describe('configureCommandBootstrap', () => {
  it('disables application seed/backfill writes for every standalone command', () => {
    delete process.env[DATABASE_SEED_ON_INIT_DISABLE_FLAG];
    configureCommandBootstrap();
    expect(process.env[DATABASE_SEED_ON_INIT_DISABLE_FLAG]).toBe('1');
    expect(shouldRunDatabaseSeedOnInit()).toBe(false);
  });
});
