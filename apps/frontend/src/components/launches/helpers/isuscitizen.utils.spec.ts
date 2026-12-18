import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { isUSCitizen } from './isuscitizen.utils';

describe('isUSCitizen', () => {
  const originalNavigator = globalThis.navigator;

  beforeEach(() => {
    vi.stubGlobal('localStorage', {
      getItem: vi.fn(),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    // @ts-ignore
    globalThis.navigator = originalNavigator;
  });

  it('returns true when localStorage explicitly stores US', () => {
    vi.mocked(localStorage.getItem).mockReturnValue('US');
    expect(isUSCitizen()).toBe(true);
  });

  it('returns false when localStorage explicitly stores GLOBAL', () => {
    vi.mocked(localStorage.getItem).mockReturnValue('GLOBAL');
    expect(isUSCitizen()).toBe(false);
  });

  it('falls back to navigator locale en-US', () => {
    vi.mocked(localStorage.getItem).mockReturnValue(null);
    // @ts-ignore
    globalThis.navigator = { language: 'en-US' };
    expect(isUSCitizen()).toBe(true);
  });

  it('falls back to navigator languages array', () => {
    vi.mocked(localStorage.getItem).mockReturnValue(null);
    // @ts-ignore
    globalThis.navigator = { languages: ['en-US', 'en'] };
    expect(isUSCitizen()).toBe(true);
  });

  it('returns false for a non-US locale', () => {
    vi.mocked(localStorage.getItem).mockReturnValue(null);
    // @ts-ignore
    globalThis.navigator = { language: 'en-GB' };
    expect(isUSCitizen()).toBe(false);
  });

  it('falls back to the locale when reading localStorage throws', () => {
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        throw new DOMException('Access is denied', 'SecurityError');
      },
    });
    // @ts-ignore
    globalThis.navigator = { language: 'en-US' };
    expect(isUSCitizen()).toBe(true);
  });

  it('does not crash when localStorage and navigator are unavailable', () => {
    vi.unstubAllGlobals();
    // @ts-ignore
    globalThis.localStorage = undefined;
    // @ts-ignore
    globalThis.navigator = undefined;
    expect(isUSCitizen()).toBe(false);
  });
});
