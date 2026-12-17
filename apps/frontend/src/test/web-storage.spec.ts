import { afterEach, describe, expect, it, vi } from 'vitest';
import { installMemoryStorage, memoryStorage } from '../../vitest.setup';

type StorageName = 'localStorage' | 'sessionStorage';

const restorers: Array<() => void> = [];

const replaceStorage = (name: StorageName, value: Storage | undefined) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, name);
  restorers.push(() => {
    if (original) {
      Object.defineProperty(globalThis, name, original);
    } else {
      delete (globalThis as unknown as Record<string, Storage | undefined>)[name];
    }
  });
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value,
  });
};

afterEach(() => {
  vi.restoreAllMocks();
  while (restorers.length) restorers.pop()?.();
});

describe('web storage shim', () => {
  // Node >= 26 exposes a sessionStorage of its own, and jsdom's Storage on
  // Node 24 is already spy-friendly, so force the shim to make this spec
  // exercise it on every Node version.
  it('routes writes through Storage.prototype so prototype spies observe them', () => {
    replaceStorage('localStorage', undefined);
    installMemoryStorage('localStorage');
    const setItem = vi.spyOn(Storage.prototype, 'setItem');

    localStorage.setItem('kan-291', 'seen');

    expect(setItem).toHaveBeenCalledWith('kan-291', 'seen');
    expect(localStorage.getItem('kan-291')).toBe('seen');
  });

  it('lets a Storage.prototype spy simulate a quota failure', () => {
    replaceStorage('sessionStorage', undefined);
    installMemoryStorage('sessionStorage');
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });

    expect(() => sessionStorage.setItem('kan-291', 'value')).toThrowError(/full/);
  });

  it('lets a spec spy on the storage instance prototype', () => {
    replaceStorage('sessionStorage', undefined);
    installMemoryStorage('sessionStorage');

    const setItem = vi
      .spyOn(Object.getPrototypeOf(window.sessionStorage), 'setItem')
      .mockImplementation(() => {
        throw new DOMException('full', 'QuotaExceededError');
      });

    expect(() => sessionStorage.setItem('kan-291', 'value')).toThrowError(/full/);
    expect(setItem).toHaveBeenCalledWith('kan-291', 'value');
  });

  it('keeps a storage that is already backed by Storage.prototype', () => {
    const existing = {
      getItem: Storage.prototype.getItem,
      setItem: Storage.prototype.setItem,
    } as Storage;
    replaceStorage('localStorage', existing);

    installMemoryStorage('localStorage');

    expect(globalThis.localStorage).toBe(existing);
  });

  it('behaves like an in-memory Storage instance', () => {
    const storage = memoryStorage();

    storage.setItem('a', '1');
    storage.setItem('b', 2 as unknown as string);

    expect(storage.length).toBe(2);
    expect(storage.key(0)).toBe('a');
    expect(storage.getItem('b')).toBe('2');
    expect(storage.getItem('missing')).toBeNull();

    storage.removeItem('a');
    expect(storage.getItem('a')).toBeNull();

    storage.clear();
    expect(storage.length).toBe(0);
  });
});
