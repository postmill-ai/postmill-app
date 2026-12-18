// jsdom does not implement Element.prototype.scrollTo / window.scrollTo, which
// components like the mobile sub-menu pill strip call to keep the active tab in
// view. Provide a no-op so rendering those components under jsdom doesn't throw.
if (typeof Element !== 'undefined' && typeof Element.prototype.scrollTo !== 'function') {
  Element.prototype.scrollTo = () => {};
}
if (typeof window !== 'undefined' && typeof window.scrollTo !== 'function') {
  (window as unknown as { scrollTo: () => void }).scrollTo = () => {};
}

// jsdom has no window.matchMedia; Mantine's use-color-scheme media queries need
// it. Any spec that renders a real MantineProvider relies on this shim.
if (typeof window !== 'undefined' && typeof window.matchMedia !== 'function') {
  (window as unknown as { matchMedia: unknown }).matchMedia = (
    query: string
  ): MediaQueryList =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList;
}

// Node >= 22 defines an experimental global `localStorage` accessor that
// returns undefined (and warns) unless --localstorage-file is set, and
// vitest's jsdom environment does not override it — so any spec touching
// localStorage fails with "Cannot read properties of undefined (reading
// 'getItem')". Provide the in-memory Storage the environment should have
// offered; it persists for the life of the test file, matching jsdom on the
// repo-pinned Node 24. Setup-level counterpart of the per-spec stubs that
// KAN-227/KAN-240 added to individual specs; sessionStorage is covered too
// for environments where it is equally unavailable.
const memoryStorage = (): Storage => {
  const values = new Map<string, string>();

  // Route calls through `Storage.prototype` so specs that spy on it (e.g. to
  // simulate a full store) observe them, exactly as they do for jsdom's own
  // Storage on Node 24. jsdom's methods reject receivers that are not real
  // Storage instances, so fall back to the map; any other error (e.g. the
  // QuotaExceededError a spy throws) belongs to the caller.
  const viaPrototype = <Args extends unknown[], Result>(
    name: 'clear' | 'getItem' | 'key' | 'removeItem' | 'setItem',
    fallback: (...args: Args) => Result,
  ): ((...args: Args) => Result) => {
    return (...args: Args) => {
      if (typeof Storage !== 'undefined') {
        try {
          return (Storage.prototype[name] as unknown as (...args: Args) => Result).call(
            storage,
            ...args,
          );
        } catch (error) {
          if ((error as Error | undefined)?.name !== 'TypeError') throw error;
        }
      }
      return fallback(...args);
    };
  };

  const storage: Storage = {
    get length() {
      return values.size;
    },
    clear: viaPrototype('clear', () => {
      values.clear();
    }),
    getItem: viaPrototype('getItem', (key: string) => values.get(key) ?? null),
    key: viaPrototype('key', (index: number) => Array.from(values.keys())[index] ?? null),
    removeItem: viaPrototype('removeItem', (key: string) => {
      values.delete(key);
    }),
    setItem: viaPrototype('setItem', (key: string, value: string) => {
      values.set(key, String(value));
    }),
  } as Storage;

  // Specs also spy on the storage's own prototype
  // (`vi.spyOn(Object.getPrototypeOf(window.sessionStorage), 'setItem')`).
  // Give the shim `Storage.prototype` as its prototype so that form finds
  // `setItem`; the own methods above still shadow it and route calls through
  // the prototype as before.
  if (typeof Storage !== 'undefined') Object.setPrototypeOf(storage, Storage.prototype);

  return storage;
};

const globalStorage = (name: 'localStorage' | 'sessionStorage'): Storage | undefined => {
  try {
    return (globalThis as unknown as Record<string, Storage | undefined>)[name];
  } catch {
    // Node's experimental accessor throws when it is not configured.
    return undefined;
  }
};

// Keep KAN-242's trigger — missing or unusable storage — and also replace a
// storage whose methods are not the global `Storage.prototype` methods:
// Node >= 26 ships its own `sessionStorage`, so a spec that spies on
// `Storage.prototype.setItem` would otherwise never see the calls.
const needsShim = (current: Storage | undefined): boolean =>
  typeof current?.getItem !== 'function' ||
  (typeof Storage !== 'undefined' && current.setItem !== Storage.prototype.setItem);

const installMemoryStorage = (name: 'localStorage' | 'sessionStorage'): void => {
  if (!needsShim(globalStorage(name))) return;
  try {
    const mock = memoryStorage();
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: mock,
    });
    if (typeof window !== 'undefined' && window !== globalThis) {
      Object.defineProperty(window, name, {
        configurable: true,
        writable: true,
        value: mock,
      });
    }
  } catch {
    // Ignore environments where the global cannot be redefined.
  }
};

installMemoryStorage('localStorage');
installMemoryStorage('sessionStorage');

// Exported for `src/test/web-storage.spec.ts`, which forces the shim on
// environments (Node 24) where jsdom provides working storage.
export { installMemoryStorage, memoryStorage };
