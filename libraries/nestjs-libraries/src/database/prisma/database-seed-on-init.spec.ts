import { describe, expect, it, vi } from 'vitest';
import {
  DATABASE_SEED_ON_INIT_DISABLE_FLAG,
  runDatabaseSeedOnInit,
  shouldRunDatabaseSeedOnInit,
} from './database-seed-on-init';

describe('database seed on init', () => {
  it('runs during normal application bootstrap unless explicitly disabled', () => {
    expect(shouldRunDatabaseSeedOnInit({})).toBe(true);
    expect(shouldRunDatabaseSeedOnInit({ [DATABASE_SEED_ON_INIT_DISABLE_FLAG]: '0' })).toBe(true);
    expect(shouldRunDatabaseSeedOnInit({ [DATABASE_SEED_ON_INIT_DISABLE_FLAG]: '1' })).toBe(false);
  });

  it('preserves the backend seed/backfill order', async () => {
    const calls: string[] = [];
    const step = (name: string) => vi.fn(async () => { calls.push(name); });
    const dependencies = {
      rbac: { seed: step('rbac') },
      backfill: { backfill: step('backfill') },
      featured: { seed: step('featured') },
      designTemplates: { seed: step('designTemplates') },
    };

    await runDatabaseSeedOnInit(dependencies);

    expect(calls).toEqual(['rbac', 'backfill', 'featured', 'designTemplates']);
  });

  it('does not start later writes when an earlier bootstrap step fails', async () => {
    const backfill = vi.fn();
    const featured = vi.fn();
    const designTemplates = vi.fn();
    await expect(runDatabaseSeedOnInit({
      rbac: { seed: vi.fn().mockRejectedValue(new Error('stop')) },
      backfill: { backfill },
      featured: { seed: featured },
      designTemplates: { seed: designTemplates },
    })).rejects.toThrow('stop');
    expect(backfill).not.toHaveBeenCalled();
    expect(featured).not.toHaveBeenCalled();
    expect(designTemplates).not.toHaveBeenCalled();
  });
});
