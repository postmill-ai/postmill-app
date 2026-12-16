import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { ChunkErrorRecovery } from './chunk-error-recovery';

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

const chunkError = () =>
  Object.assign(new Error('Loading chunk 12 failed'), {
    name: 'ChunkLoadError',
  });

const rejectionEvent = (reason: unknown) => {
  const event = new Event('unhandledrejection');
  Object.defineProperty(event, 'reason', { value: reason });
  return event;
};

describe('ChunkErrorRecovery', () => {
  const locationDescriptor = Object.getOwnPropertyDescriptor(
    window,
    'location',
  );
  let sessionDescriptor: PropertyDescriptor | undefined;
  let reload: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    sessionDescriptor = Object.getOwnPropertyDescriptor(window, 'sessionStorage');
    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      value: memoryStorage(),
    });
    reload = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { reload },
    });
  });

  afterEach(() => {
    if (locationDescriptor) {
      Object.defineProperty(window, 'location', locationDescriptor);
    }
    if (sessionDescriptor) {
      Object.defineProperty(window, 'sessionStorage', sessionDescriptor);
    } else {
      delete (window as unknown as Partial<Window>).sessionStorage;
    }
  });

  it('reloads once for a rejected dynamic import', () => {
    render(<ChunkErrorRecovery />);

    window.dispatchEvent(rejectionEvent(chunkError()));
    window.dispatchEvent(rejectionEvent(chunkError()));

    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('recovers a later stale-chunk failure after the reload cooldown', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      render(<ChunkErrorRecovery />);

      window.dispatchEvent(rejectionEvent(chunkError()));
      expect(reload).toHaveBeenCalledTimes(1);

      // A later deployment invalidates chunks again. The previous attempt must
      // not disable recovery for the rest of the tab session.
      vi.setSystemTime(new Date('2026-01-01T00:00:31Z'));
      window.dispatchEvent(rejectionEvent(chunkError()));

      expect(reload).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not treat the legacy once-per-session flag as a recent attempt', () => {
    window.sessionStorage.setItem('chunk-reload-attempted', '1');
    render(<ChunkErrorRecovery />);

    window.dispatchEvent(rejectionEvent(chunkError()));

    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('does not reload when the attempt cannot be persisted', () => {
    const blockedStorage = memoryStorage();
    blockedStorage.setItem = () => {
      throw new Error('storage blocked');
    };
    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      value: blockedStorage,
    });
    render(<ChunkErrorRecovery />);

    window.dispatchEvent(rejectionEvent(chunkError()));

    expect(reload).not.toHaveBeenCalled();
  });

  it('reloads for an ErrorEvent carrying the chunk error', () => {
    render(<ChunkErrorRecovery />);

    window.dispatchEvent(
      new ErrorEvent('error', {
        error: chunkError(),
        message: 'Loading chunk 12 failed',
      }),
    );

    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('reloads for an ErrorEvent that only carries the message', () => {
    render(<ChunkErrorRecovery />);

    window.dispatchEvent(
      new ErrorEvent('error', { message: 'Loading chunk 12 failed' }),
    );

    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('ignores unrelated errors', () => {
    render(<ChunkErrorRecovery />);

    window.dispatchEvent(rejectionEvent(new Error('Network request failed')));
    window.dispatchEvent(
      new ErrorEvent('error', {
        error: new Error('Network request failed'),
        message: 'Network request failed',
      }),
    );

    expect(reload).not.toHaveBeenCalled();
  });

  it('does not reload when the once-per-session guard cannot be persisted', () => {
    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      get() {
        throw new DOMException('Site data is blocked', 'SecurityError');
      },
    });
    render(<ChunkErrorRecovery />);

    expect(() => window.dispatchEvent(rejectionEvent(chunkError()))).not.toThrow();

    expect(reload).not.toHaveBeenCalled();
  });
});
