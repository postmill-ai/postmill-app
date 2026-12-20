import 'react';

/**
 * React 19.2 ships the stable `useEffectEvent`, but the repo pins
 * `@types/react` 19.1.8, whose declarations predate it. Remove this shim once
 * the types package is bumped to >= 19.2.
 */
declare module 'react' {
  function useEffectEvent<T extends (...args: never[]) => unknown>(callback: T): T;
}
