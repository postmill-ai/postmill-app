/**
 * Thin wrapper around Web Storage that swallows the errors thrown when
 * storage is unavailable (cookies blocked, private mode, quota exceeded, etc.).
 *
 * The helpers accept the storage object on every call so tests that redefine
 * `window.localStorage`/`window.sessionStorage` still work.
 */

export const storageGet = (
  storage: Storage | undefined,
  key: string,
): string | null => {
  try {
    return storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
};

export const storageSet = (
  storage: Storage | undefined,
  key: string,
  value: string,
): void => {
  try {
    storage?.setItem(key, value);
  } catch {
    // Storage unavailable: preferences/handoffs that rely on it degrade gracefully.
  }
};

export const storageRemove = (
  storage: Storage | undefined,
  key: string,
): void => {
  try {
    storage?.removeItem(key);
  } catch {
    // Storage unavailable: nothing to remove.
  }
};
