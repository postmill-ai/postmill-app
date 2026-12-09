import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ColorSwatch } from './controls';

vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ orgId: 'org-1' }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

const RECENTS_KEY = 'designer-recent-colors-org-1';

// Node's experimental global `localStorage` can shadow jsdom's, so the spec
// installs its own Storage — same approach as safe-storage.spec.ts.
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

const install = (value: Storage) => {
  Object.defineProperty(window, 'localStorage', { configurable: true, value });
};

const openAndPick = () => {
  fireEvent.click(screen.getByRole('button', { name: '#FFFFFF' }));
  fireEvent.click(screen.getByRole('button', { name: '#EF4444' }));
};

describe('ColorSwatch recent colours', () => {
  let localDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    localDescriptor = Object.getOwnPropertyDescriptor(window, 'localStorage');
    install(memoryStorage());
  });

  afterEach(() => {
    if (localDescriptor) {
      Object.defineProperty(window, 'localStorage', localDescriptor);
    } else {
      delete (window as unknown as Partial<Window>).localStorage;
    }
  });

  it('applies the picked colour when localStorage is blocked', () => {
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        throw new DOMException('Site data is blocked', 'SecurityError');
      },
    });
    const onChange = vi.fn();

    render(<ColorSwatch value="#FFFFFF" onChange={onChange} />);

    // A throwing storage getter must surface neither from the recents read on
    // open nor from the write that follows the pick; the pick still applies.
    expect(() => openAndPick()).not.toThrow();
    expect(onChange).toHaveBeenCalledWith('#EF4444');
  });

  it('records the picked colour as a recent when storage works', () => {
    const onChange = vi.fn();

    render(<ColorSwatch value="#FFFFFF" onChange={onChange} />);

    openAndPick();

    expect(onChange).toHaveBeenCalledWith('#EF4444');
    expect(JSON.parse(window.localStorage.getItem(RECENTS_KEY) || '[]')).toEqual([
      '#EF4444',
    ]);
  });
});
