import { describe, expect, it, vi } from 'vitest';
import { storageGet, storageRemove, storageSet } from './safe-storage';

describe('safe-storage', () => {
  it('returns null when storage is undefined', () => {
    expect(storageGet(undefined, 'key')).toBeNull();
  });

  it('returns the stored value when storage works', () => {
    const storage = {
      getItem: vi.fn().mockReturnValue('value'),
      setItem: vi.fn(),
      removeItem: vi.fn(),
      key: vi.fn(),
      clear: vi.fn(),
      length: 0,
    } as unknown as Storage;

    expect(storageGet(storage, 'key')).toBe('value');
    expect(storage.getItem).toHaveBeenCalledWith('key');
  });

  it('swallows getItem errors and returns null', () => {
    const storage = {
      getItem: vi.fn().mockImplementation(() => {
        throw new DOMException('SecurityError');
      }),
    } as unknown as Storage;

    expect(storageGet(storage, 'key')).toBeNull();
  });

  it('swallows setItem errors', () => {
    const storage = {
      setItem: vi.fn().mockImplementation(() => {
        throw new DOMException('QuotaExceededError');
      }),
    } as unknown as Storage;

    expect(() => storageSet(storage, 'key', 'value')).not.toThrow();
    expect(storage.setItem).toHaveBeenCalledWith('key', 'value');
  });

  it('swallows removeItem errors', () => {
    const storage = {
      removeItem: vi.fn().mockImplementation(() => {
        throw new DOMException('SecurityError');
      }),
    } as unknown as Storage;

    expect(() => storageRemove(storage, 'key')).not.toThrow();
    expect(storage.removeItem).toHaveBeenCalledWith('key');
  });
});
