import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getStorage,
  storageGet,
  storageRemove,
  storageSet,
  type StorageKind,
} from './safe-storage';

type StorageName = 'localStorage' | 'sessionStorage';

const memoryStorage = (): Storage => {
  const values = new Map<string, string>();

  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key: string) => values.get(key) ?? null,
    key: (index: number) => Array.from(values.keys())[index] ?? null,
    removeItem: (key: string) => {
      values.delete(key);
    },
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  } as Storage;
};

const install = (name: StorageName, value: Storage) => {
  Object.defineProperty(window, name, { configurable: true, value });
};

const block = (name: StorageName) => {
  Object.defineProperty(window, name, {
    configurable: true,
    get() {
      throw new DOMException('Site data is blocked', 'SecurityError');
    },
  });
};

const kindFor = (name: StorageName): StorageKind =>
  name === 'localStorage' ? 'local' : 'session';

const storageNames: StorageName[] = ['localStorage', 'sessionStorage'];

describe('safe-storage', () => {
  let localDescriptor: PropertyDescriptor | undefined;
  let sessionDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    localDescriptor = Object.getOwnPropertyDescriptor(window, 'localStorage');
    sessionDescriptor = Object.getOwnPropertyDescriptor(window, 'sessionStorage');
    install('localStorage', memoryStorage());
    install('sessionStorage', memoryStorage());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (localDescriptor) {
      Object.defineProperty(window, 'localStorage', localDescriptor);
    } else {
      delete (window as unknown as Partial<Window>).localStorage;
    }
    if (sessionDescriptor) {
      Object.defineProperty(window, 'sessionStorage', sessionDescriptor);
    } else {
      delete (window as unknown as Partial<Window>).sessionStorage;
    }
  });

  it('reads, writes and removes values in local storage', () => {
    expect(storageSet('local', 'key', 'value')).toBe(true);

    expect(storageGet('local', 'key')).toBe('value');

    storageRemove('local', 'key');

    expect(storageGet('local', 'key')).toBeNull();
  });

  it('reads, writes and removes values in session storage', () => {
    expect(storageSet('session', 'key', 'value')).toBe(true);

    expect(storageGet('session', 'key')).toBe('value');

    storageRemove('session', 'key');

    expect(storageGet('session', 'key')).toBeNull();
  });

  it.each(storageNames)(
    'does not throw when reading window.%s throws',
    (name) => {
      block(name);
      const kind = kindFor(name);

      expect(() => storageGet(kind, 'key')).not.toThrow();
      expect(storageGet(kind, 'key')).toBeNull();
      expect(storageSet(kind, 'key', 'value')).toBe(false);
      expect(() => storageRemove(kind, 'key')).not.toThrow();
    },
  );

  it.each(storageNames)(
    'swallows window.%s method errors',
    (name) => {
      const kind = kindFor(name);
      const storage = memoryStorage();

      vi.spyOn(storage, 'getItem').mockImplementation(() => {
        throw new DOMException('Blocked', 'SecurityError');
      });
      vi.spyOn(storage, 'setItem').mockImplementation(() => {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      });
      vi.spyOn(storage, 'removeItem').mockImplementation(() => {
        throw new DOMException('Blocked', 'SecurityError');
      });
      install(name, storage);

      expect(storageGet(kind, 'key')).toBeNull();
      expect(storageSet(kind, 'key', 'value')).toBe(false);
      expect(() => storageRemove(kind, 'key')).not.toThrow();
    },
  );

  it('reports a write that cannot be read back as failed', () => {
    const storage = memoryStorage();
    vi.spyOn(storage, 'setItem').mockImplementation(() => {});
    install('sessionStorage', storage);

    expect(storageSet('session', 'key', 'value')).toBe(false);
  });

  it('returns undefined when resolving storage is blocked', () => {
    block('localStorage');

    expect(getStorage('local')).toBeUndefined();
  });
});
