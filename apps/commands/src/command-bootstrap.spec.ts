import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DATABASE_SEED_ON_INIT_DISABLE_FLAG,
  startDatabaseSeedOnInit,
  shouldRunDatabaseSeedOnInit,
} from '@postmill-ai/nestjs-libraries/database/prisma/database-seed-on-init';
import { configureCommandBootstrap, createCommandApplicationContext } from './command-bootstrap';

const previous = process.env[DATABASE_SEED_ON_INIT_DISABLE_FLAG];

afterEach(() => {
  if (previous === undefined) delete process.env[DATABASE_SEED_ON_INIT_DISABLE_FLAG];
  else process.env[DATABASE_SEED_ON_INIT_DISABLE_FLAG] = previous;
});

const createDependencies = () => {
  const calls: string[] = [];
  const step = (name: string) => vi.fn(async () => { calls.push(name); });
  return {
    calls,
    dependencies: {
      rbac: { seed: step('rbac') },
      backfill: { backfill: step('backfill') },
      featured: { seed: step('featured') },
      designTemplates: { seed: step('designTemplates') },
    },
  };
};

describe('configureCommandBootstrap', () => {
  it('disables application seed/backfill writes for every standalone command', () => {
    delete process.env[DATABASE_SEED_ON_INIT_DISABLE_FLAG];
    configureCommandBootstrap();
    expect(process.env[DATABASE_SEED_ON_INIT_DISABLE_FLAG]).toBe('1');
    expect(shouldRunDatabaseSeedOnInit()).toBe(false);
  });

  it('starts no boot seeder through the real RBAC_SEED_ON_INIT factory', async () => {
    delete process.env[DATABASE_SEED_ON_INIT_DISABLE_FLAG];
    configureCommandBootstrap();
    const { dependencies, calls } = createDependencies();

    expect(startDatabaseSeedOnInit(dependencies)).toBe(false);
    expect(calls).toEqual([]);
    expect(dependencies.rbac.seed).not.toHaveBeenCalled();
    expect(dependencies.backfill.backfill).not.toHaveBeenCalled();
    expect(dependencies.featured.seed).not.toHaveBeenCalled();
    expect(dependencies.designTemplates.seed).not.toHaveBeenCalled();
  });

  it('still runs the four backend boot seeders in order when not suppressed', async () => {
    delete process.env[DATABASE_SEED_ON_INIT_DISABLE_FLAG];
    const { dependencies, calls } = createDependencies();

    const started = startDatabaseSeedOnInit(dependencies);
    expect(started).not.toBe(false);
    await started;

    expect(calls).toEqual(['rbac', 'backfill', 'featured', 'designTemplates']);
  });

  it('applies the command bootstrap before creating the Nest context', async () => {
    delete process.env[DATABASE_SEED_ON_INIT_DISABLE_FLAG];
    let flagDuringContextCreation: string | undefined;

    await createCommandApplicationContext(async () => {
      flagDuringContextCreation = process.env[DATABASE_SEED_ON_INIT_DISABLE_FLAG];
      return 'context';
    });

    expect(flagDuringContextCreation).toBe('1');
  });
});
