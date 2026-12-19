import { afterEach, describe, expect, it, vi } from 'vitest';
import { SeedDemo } from './seed-demo';

const makeCommand = () => {
  const events: string[] = [];
  const rbac = {
    seed: vi.fn(async () => {
      events.push('rbac');
    }),
  };
  const demo = {
    seed: vi.fn(async () => {
      events.push('demo');
    }),
  };
  return {
    command: new SeedDemo(rbac as any, demo as any),
    rbac,
    demo,
    events,
  };
};

describe('SeedDemo', () => {
  const originalArgv = process.argv;

  afterEach(() => {
    process.argv = originalArgv;
  });

  it('seeds RBAC before the demo fixtures', async () => {
    const { command, rbac, demo, events } = makeCommand();

    await command.run();

    expect(rbac.seed).toHaveBeenCalledTimes(1);
    expect(demo.seed).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['rbac', 'demo']);
  });

  it('does not seed demo fixtures when the RBAC seed fails', async () => {
    const { command, rbac, demo } = makeCommand();
    rbac.seed.mockRejectedValue(new Error('rbac down'));

    await expect(command.run()).rejects.toThrow('rbac down');

    expect(demo.seed).not.toHaveBeenCalled();
  });

  it('passes --reset through to the demo seeder', async () => {
    process.argv = [...originalArgv, '--reset'];
    const { command, demo } = makeCommand();

    await command.run();

    expect(demo.seed).toHaveBeenCalledWith({ reset: true });
  });
});
