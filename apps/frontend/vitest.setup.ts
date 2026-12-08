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

if (typeof globalThis.localStorage?.getItem !== 'function') {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: memoryStorage(),
  });
}
if (typeof globalThis.sessionStorage?.getItem !== 'function') {
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: memoryStorage(),
  });
}
