import { describe, expect, it, vi } from 'vitest';
import {
  DATABASE_SEED_ON_INIT_DISABLE_FLAG,
  runDatabaseSeedOnInit,
  shouldRunDatabaseSeedOnInit,
} from './database-seed-on-init';

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

// Flushes pending promise chains without depending on fake timers.
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

const makeDependencies = (overrides: {
  rbac?: { seed: () => Promise<void> };
  backfill?: { backfill: () => Promise<void> };
  featured?: { seed: () => Promise<void> };
  designTemplates?: { seed: () => Promise<void> };
  demo?: { seed: () => Promise<void> };
  onError?: (step: string, error: unknown) => void;
} = {}) => ({
  rbac: { seed: vi.fn(async () => {}) },
  backfill: { backfill: vi.fn(async () => {}) },
  featured: { seed: vi.fn(async () => {}) },
  designTemplates: { seed: vi.fn(async () => {}) },
  onError: vi.fn(),
  ...overrides,
});

describe('database seed on init', () => {
  it('runs during normal application bootstrap unless explicitly disabled', () => {
    expect(shouldRunDatabaseSeedOnInit({})).toBe(true);
    expect(shouldRunDatabaseSeedOnInit({ [DATABASE_SEED_ON_INIT_DISABLE_FLAG]: '0' })).toBe(true);
    expect(shouldRunDatabaseSeedOnInit({ [DATABASE_SEED_ON_INIT_DISABLE_FLAG]: '1' })).toBe(false);
  });

  it('seeds RBAC before starting any other step', async () => {
    const calls: string[] = [];
    await runDatabaseSeedOnInit(makeDependencies({
      rbac: {
        seed: vi.fn(async () => {
          calls.push('rbac:start');
          await flush();
          calls.push('rbac:end');
        }),
      },
      backfill: { backfill: vi.fn(async () => { calls.push('backfill'); }) },
      featured: { seed: vi.fn(async () => { calls.push('featured'); }) },
      designTemplates: { seed: vi.fn(async () => { calls.push('designTemplates'); }) },
    }));

    expect(calls[0]).toBe('rbac:start');
    expect(calls.indexOf('rbac:end')).toBeLessThan(calls.indexOf('backfill'));
    expect(calls.indexOf('rbac:end')).toBeLessThan(calls.indexOf('featured'));
    expect(calls.indexOf('rbac:end')).toBeLessThan(calls.indexOf('designTemplates'));
  });

  it('does not delay the seeders behind a slow backfill', async () => {
    const backfillGate = deferred();
    const featured = vi.fn(async () => {});
    const designTemplates = vi.fn(async () => {});
    let settled = false;

    const run = runDatabaseSeedOnInit(makeDependencies({
      backfill: { backfill: vi.fn(() => backfillGate.promise) },
      featured: { seed: featured },
      designTemplates: { seed: designTemplates },
    }));
    run.then(() => { settled = true; });

    await flush();

    expect(featured).toHaveBeenCalledTimes(1);
    expect(designTemplates).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);

    backfillGate.resolve();
    await run;
    expect(settled).toBe(true);
  });

  it('keeps each step failure isolated and reports it', async () => {
    const rbacError = new Error('rbac down');
    const backfillError = new Error('backfill down');
    const featuredError = new Error('featured down');
    const designTemplates = vi.fn(async () => {});
    const onError = vi.fn();

    await expect(runDatabaseSeedOnInit(makeDependencies({
      rbac: { seed: vi.fn().mockRejectedValue(rbacError) },
      backfill: { backfill: vi.fn().mockRejectedValue(backfillError) },
      featured: { seed: vi.fn().mockRejectedValue(featuredError) },
      designTemplates: { seed: designTemplates },
      onError,
    }))).resolves.toBeUndefined();

    expect(designTemplates).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith('RBAC seed', rbacError);
    expect(onError).toHaveBeenCalledWith('backfill', backfillError);
    expect(onError).toHaveBeenCalledWith('featured providers', featuredError);
    expect(onError).not.toHaveBeenCalledWith('design templates', expect.anything());
  });

  it('runs demo fixtures after RBAC seeding, without waiting on the backfill', async () => {
    const rbacGate = deferred();
    const backfillGate = deferred();
    const events: string[] = [];
    const demo = vi.fn(async () => {
      events.push('demo');
    });

    const run = runDatabaseSeedOnInit(makeDependencies({
      rbac: {
        seed: vi.fn(async () => {
          await rbacGate.promise;
          events.push('rbac:end');
        }),
      },
      backfill: {
        backfill: vi.fn(async () => {
          await backfillGate.promise;
          events.push('backfill');
        }),
      },
      demo: { seed: demo },
    }));

    await flush();
    expect(demo).not.toHaveBeenCalled();

    rbacGate.resolve();
    await flush();
    expect(demo).toHaveBeenCalledTimes(1);
    // Demo starts only after RBAC, and the backfill is still in flight: demo
    // must not queue behind the slow step.
    expect(events).toEqual(['rbac:end', 'demo']);

    backfillGate.resolve();
    await run;
  });

  it('isolates a demo fixture failure and reports it', async () => {
    const demoError = new Error('demo down');
    const designTemplates = vi.fn(async () => {});
    const onError = vi.fn();

    await runDatabaseSeedOnInit(makeDependencies({
      demo: { seed: vi.fn().mockRejectedValue(demoError) },
      designTemplates: { seed: designTemplates },
      onError,
    }));

    expect(designTemplates).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith('demo fixtures', demoError);
  });

  it('still runs the independent seeders when RBAC seeding fails', async () => {
    const featured = vi.fn(async () => {});
    const designTemplates = vi.fn(async () => {});
    const backfill = vi.fn(async () => {});
    const onError = vi.fn();

    await runDatabaseSeedOnInit(makeDependencies({
      rbac: { seed: vi.fn().mockRejectedValue(new Error('rbac down')) },
      backfill: { backfill },
      featured: { seed: featured },
      designTemplates: { seed: designTemplates },
      onError,
    }));

    expect(backfill).toHaveBeenCalledTimes(1);
    expect(featured).toHaveBeenCalledTimes(1);
    expect(designTemplates).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
  });
});
