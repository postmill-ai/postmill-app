import { describe, it, expect } from 'vitest';
import type { Dispatcher } from 'undici';
import {
  getVpnDispatcher,
  runWithVpnDispatcher,
} from './vpn.context';

describe('vpn.context', () => {
  it('installs the dispatcher for the async subtree only', async () => {
    const dispatcher = { tag: 'channel-vpn' } as unknown as Dispatcher;

    const seen = await runWithVpnDispatcher(dispatcher, async () => {
      await Promise.resolve();
      return getVpnDispatcher();
    });

    expect(seen).toBe(dispatcher);
    expect(getVpnDispatcher()).toBeUndefined();
  });

  it('inherits the ambient dispatcher when none is supplied', async () => {
    const ambient = { tag: 'outer-vpn' } as unknown as Dispatcher;

    const seen = await runWithVpnDispatcher(ambient, () =>
      runWithVpnDispatcher(undefined, async () => {
        await Promise.resolve();
        return getVpnDispatcher();
      }),
    );

    expect(seen).toBe(ambient);
  });

  it('overrides the ambient dispatcher when a new one is resolved', async () => {
    const ambient = { tag: 'outer-vpn' } as unknown as Dispatcher;
    const inner = { tag: 'inner-vpn' } as unknown as Dispatcher;

    const seen = await runWithVpnDispatcher(ambient, () =>
      runWithVpnDispatcher(inner, () => getVpnDispatcher()),
    );

    expect(seen).toBe(inner);
  });

  it('stays on direct egress when no dispatcher exists at any level', async () => {
    const seen = await runWithVpnDispatcher(undefined, () =>
      getVpnDispatcher(),
    );

    expect(seen).toBeUndefined();
  });
});
