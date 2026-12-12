import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, renderHook } from '@testing-library/react';

let search = '';
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(search),
}));

import ReturnUrlComponent, { useReturnUrl } from './return.url.component';
import { navigateAfterAuth } from '@postmill-ai/frontend/components/auth/sso-popup';

const target = '/oauth/authorize?client=federation&state=state-1';
const otherTarget = '/settings/templates/callback?code=other';
const recordPrefix = 'returnUrl:destination:';

type Records = Record<string, { url: string; expiresAt: number }>;

const records = (): Records => {
  const found: Records = {};
  for (let index = 0; index < window.localStorage.length; index += 1) {
    const key = window.localStorage.key(index);
    if (key?.startsWith(recordPrefix)) {
      found[key.slice(recordPrefix.length)] = JSON.parse(
        window.localStorage.getItem(key) as string
      ) as { url: string; expiresAt: number };
    }
  }
  return found;
};
const storedAttempt = () => window.sessionStorage.getItem('returnUrl:attempt');
const storedUrlForCurrentAttempt = () => {
  const attemptId = storedAttempt();
  return attemptId ? (records()[attemptId]?.url ?? null) : null;
};

const parkOtherTab = (attemptId: string, url: string) => {
  window.localStorage.setItem(
    `${recordPrefix}${attemptId}`,
    JSON.stringify({ url, expiresAt: Date.now() + 60_000 })
  );
};

const setPathname = (pathname: string) => {
  window.history.replaceState({}, '', pathname);
};

describe('ReturnUrlComponent', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    search = '';
    setPathname('/');
  });

  it('stores a relative return URL', () => {
    search = `returnUrl=${encodeURIComponent(target)}`;
    render(<ReturnUrlComponent />);
    expect(storedUrlForCurrentAttempt()).toBe(target);
    expect(storedAttempt()).toBeTruthy();
  });

  it('stores an absolute return URL on the browser origin as a path', () => {
    const absolute = `${window.location.origin}/launches?x=1`;
    search = `returnUrl=${encodeURIComponent(absolute)}`;
    render(<ReturnUrlComponent />);
    expect(storedUrlForCurrentAttempt()).toBe('/launches?x=1');
  });

  it.each([
    'https://evil.example.com/',
    '//evil.example.com/',
    '/\\evil.example.com/',
    'https://localhost:4200/oauth/authorize?client=federation',
  ])('does not store the off-origin return URL %s', (value) => {
    search = `returnUrl=${encodeURIComponent(value)}`;
    render(<ReturnUrlComponent />);
    expect(records()).toEqual({});
    expect(storedAttempt()).toBeNull();
  });

  it('stores nothing when there is no returnUrl', () => {
    search = '';
    render(<ReturnUrlComponent />);
    expect(records()).toEqual({});
    expect(storedAttempt()).toBeNull();
  });

  it('does not park an auth page as a destination', () => {
    search = `returnUrl=${encodeURIComponent('/auth/login')}`;
    render(<ReturnUrlComponent />);
    expect(records()).toEqual({});
  });

  it('keeps the parked return URL when the visitor moves to an auth page without one', () => {
    search = `returnUrl=${encodeURIComponent(target)}`;
    const view = render(<ReturnUrlComponent />);
    search = '';
    view.rerender(<ReturnUrlComponent />);
    expect(storedUrlForCurrentAttempt()).toBe(target);
  });

  it('keeps the parked return URL when a provider callback page mounts', () => {
    search = `returnUrl=${encodeURIComponent(target)}`;
    render(<ReturnUrlComponent />);
    search = 'code=abc&provider=GOOGLE';
    render(<ReturnUrlComponent />);
    expect(storedUrlForCurrentAttempt()).toBe(target);
  });

  it('keeps the attempt id when the same destination is parked again', () => {
    search = `returnUrl=${encodeURIComponent(target)}`;
    const view = render(<ReturnUrlComponent />);
    const attemptId = storedAttempt();
    view.rerender(<ReturnUrlComponent />);
    expect(storedAttempt()).toBe(attemptId);
    expect(Object.keys(records())).toEqual([attemptId]);
  });

  it('leaves another tab’s destination untouched when this tab consumes its own', () => {
    search = `returnUrl=${encodeURIComponent(target)}`;
    render(<ReturnUrlComponent />);
    parkOtherTab('other-tab-attempt', otherTarget);

    const { result } = renderHook(() => useReturnUrl());

    expect(result.current.getAndClear()).toBe(target);
    expect(records()).toEqual({
      'other-tab-attempt': expect.objectContaining({ url: otherTarget }),
    });
  });

  it('does not overwrite another tab’s destination when a new flow starts', () => {
    parkOtherTab('other-tab-attempt', otherTarget);
    search = `returnUrl=${encodeURIComponent(target)}`;
    render(<ReturnUrlComponent />);

    expect(storedUrlForCurrentAttempt()).toBe(target);
    expect(records()['other-tab-attempt']?.url).toBe(otherTarget);
  });

  it('consumes only the destination parked by the same authentication attempt', () => {
    search = `returnUrl=${encodeURIComponent(target)}`;
    render(<ReturnUrlComponent />);
    const { result } = renderHook(() => useReturnUrl());
    const attemptId = result.current.getAttemptId();

    expect(result.current.getAndClear('another-attempt')).toBeNull();
    expect(storedUrlForCurrentAttempt()).toBe(target);
    expect(storedAttempt()).toBe(attemptId);

    act(() => {
      expect(result.current.getAndClear(attemptId)).toBe(target);
    });
    expect(records()).toEqual({});
    expect(storedAttempt()).toBeNull();
  });

  it('does not consume a destination when the attempt started without one', () => {
    search = `returnUrl=${encodeURIComponent(target)}`;
    render(<ReturnUrlComponent />);
    const { result } = renderHook(() => useReturnUrl());

    expect(result.current.getAndClear(null)).toBeNull();
    expect(storedUrlForCurrentAttempt()).toBe(target);
  });

  it('lets a tab that started no flow adopt the newest unexpired destination', () => {
    search = `returnUrl=${encodeURIComponent(target)}`;
    render(<ReturnUrlComponent />);
    // A link from an email opens a new tab: localStorage survives, the
    // originating tab's sessionStorage does not.
    window.sessionStorage.clear();
    setPathname('/auth/activate/code-1');

    const { result } = renderHook(() => useReturnUrl());
    expect(result.current.getAndClear()).toBe(target);
    expect(records()).toEqual({});
    expect(storedAttempt()).toBeNull();
  });

  it('does not adopt an expired destination in a new tab', () => {
    search = `returnUrl=${encodeURIComponent(target)}`;
    render(<ReturnUrlComponent />);
    const attemptId = storedAttempt()!;
    window.localStorage.setItem(
      `${recordPrefix}${attemptId}`,
      JSON.stringify({ url: target, expiresAt: Date.now() - 1 })
    );
    window.sessionStorage.clear();
    setPathname('/auth/activate/code-1');

    const { result } = renderHook(() => useReturnUrl());
    expect(result.current.getAndClear()).toBeNull();
    expect(records()).toEqual({});
  });

  it('drops a destination this tab replaced, so a later sign-in cannot resurrect it', () => {
    search = `returnUrl=${encodeURIComponent(target)}`;
    const view = render(<ReturnUrlComponent />);
    const firstAttempt = storedAttempt();

    search = `returnUrl=${encodeURIComponent(otherTarget)}`;
    view.rerender(<ReturnUrlComponent />);
    const secondAttempt = storedAttempt();

    expect(firstAttempt).toBeTruthy();
    expect(secondAttempt).not.toBe(firstAttempt);
    expect(Object.keys(records())).toEqual([secondAttempt]);

    const { result } = renderHook(() => useReturnUrl());
    expect(result.current.getAndClear()).toBe(otherTarget);
    expect(records()).toEqual({});
  });

  it('a plain sign-in in a fresh tab leaves another tab’s destination alone', () => {
    parkOtherTab('other-tab-attempt', otherTarget);
    setPathname('/auth/login');

    const { result } = renderHook(() => useReturnUrl());
    expect(result.current.getAndClear()).toBeNull();
    expect(records()['other-tab-attempt']?.url).toBe(otherTarget);
    expect(storedAttempt()).toBeNull();
  });

  it('lets a password-reset tab resume the destination at the sign-in that follows', () => {
    parkOtherTab('registration-attempt', target);
    setPathname('/auth/forgot/token-1');

    // The reset page adopts the registration's destination without consuming
    // it, so the sign-in that follows can still claim it.
    render(<ReturnUrlComponent />);
    expect(storedAttempt()).toBe('registration-attempt');
    expect(records()['registration-attempt']?.url).toBe(target);

    setPathname('/auth/login');
    const { result } = renderHook(() => useReturnUrl());
    expect(result.current.getAndClear()).toBe(target);
    expect(records()).toEqual({});
    expect(storedAttempt()).toBeNull();
  });
});

describe('ReturnUrlComponent — new tab from an email link', () => {
  const location = {
    href: 'https://app.example.com/auth/activate/code-1',
    origin: 'https://app.example.com',
    pathname: '/auth/activate/code-1',
    search: '',
    reload: vi.fn(),
  };
  const originalLocation = window.location;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    Object.defineProperty(window, 'location', {
      value: originalLocation,
      writable: true,
      configurable: true,
    });
  });

  it('completes onboarding at the destination parked by registration', () => {
    search = `returnUrl=${encodeURIComponent(target)}`;
    render(<ReturnUrlComponent />);
    window.sessionStorage.clear();

    Object.defineProperty(window, 'location', {
      value: location,
      writable: true,
      configurable: true,
    });
    location.href = 'https://app.example.com/auth/activate/code-1';

    const { result } = renderHook(() => useReturnUrl());
    navigateAfterAuth('onboarding', result.current.getAndClear);

    expect(location.href).toBe(target);
  });
});
