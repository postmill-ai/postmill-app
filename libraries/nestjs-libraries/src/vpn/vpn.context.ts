import { AsyncLocalStorage } from 'node:async_hooks';
import type { Dispatcher } from 'undici';

// Carries the per-channel VPN proxy dispatcher across the async call tree of a
// single publish, so `SocialAbstract.fetch()` can pick it up without every
// provider's `post()` signature having to thread it through. Providers are
// singletons — a per-instance field would be clobbered by concurrent posts, so
// AsyncLocalStorage is the only safe channel (mirrors chat/async.storage.ts).
type VpnCtx = { dispatcher?: Dispatcher };

const als = new AsyncLocalStorage<VpnCtx>();

// Enter `dispatcher` for the async subtree of `fn`. An undefined dispatcher does
// NOT open an empty context: it inherits the caller's ambient dispatcher, so a
// nested out-of-publish call (a token refresh inside a channel-scoped release
// deletion, a tool call retried inside a dispatcher) keeps the proxy when its
// own re-resolution finds nothing. With no ambient dispatcher this is direct
// egress, as before.
export function runWithVpnDispatcher<T>(
  dispatcher: Dispatcher | undefined,
  fn: () => Promise<T> | T,
): Promise<T> | T {
  if (!dispatcher) return fn();
  return als.run({ dispatcher }, fn);
}

export function getVpnDispatcher(): Dispatcher | undefined {
  return als.getStore()?.dispatcher;
}
