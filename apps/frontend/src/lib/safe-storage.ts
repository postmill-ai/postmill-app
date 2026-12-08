/**
 * Thin wrapper around Web Storage that swallows the errors thrown when
 * storage is unavailable (cookies blocked, private mode, quota exceeded, etc.).
 *
 * Callers pass the storage *kind*, never the storage object: reading
 * `window.localStorage` itself throws a `SecurityError` when site data is
 * blocked, and argument evaluation happens before the helper runs. Resolving
 * the storage inside the helper keeps that read in the same `try` as the
 * `getItem`/`setItem`/`removeItem` call.
 */

export type StorageKind = 'local' | 'session';

const resolveStorage = (kind: StorageKind): Storage | undefined => {
  if (typeof window === 'undefined') return undefined;
  try {
    return kind === 'local' ? window.localStorage : window.sessionStorage;
  } catch {
    return undefined;
  }
};

/** Resolve storage without throwing; `undefined` when it is unavailable. */
export const getStorage = (kind: StorageKind): Storage | undefined =>
  resolveStorage(kind);

export const storageGet = (kind: StorageKind, key: string): string | null => {
  try {
    return resolveStorage(kind)?.getItem(key) ?? null;
  } catch {
    return null;
  }
};

export const storageSet = (
  kind: StorageKind,
  key: string,
  value: string,
): void => {
  try {
    resolveStorage(kind)?.setItem(key, value);
  } catch {
    // Storage unavailable: preferences/handoffs that rely on it degrade gracefully.
  }
};

export const storageRemove = (kind: StorageKind, key: string): void => {
  try {
    resolveStorage(kind)?.removeItem(key);
  } catch {
    // Storage unavailable: nothing to remove.
  }
};
