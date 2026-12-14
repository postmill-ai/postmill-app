import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from '@testing-library/react';

let search = '';
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(search),
}));

import ReturnUrlComponent from './return.url.component';

const target = '/oauth/authorize?client=federation&state=state-1';
const stored = () => window.localStorage.getItem('returnUrl');

describe('ReturnUrlComponent', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('stores a relative return URL', () => {
    search = `returnUrl=${encodeURIComponent(target)}`;
    render(<ReturnUrlComponent />);
    expect(stored()).toBe(target);
  });

  it('stores an absolute return URL on the browser origin as a path', () => {
    const absolute = `${window.location.origin}/launches?x=1`;
    search = `returnUrl=${encodeURIComponent(absolute)}`;
    render(<ReturnUrlComponent />);
    expect(stored()).toBe('/launches?x=1');
  });

  it.each([
    'https://evil.example.com/',
    '//evil.example.com/',
    '/\\evil.example.com/',
    'https://localhost:4200/oauth/authorize?client=federation',
  ])('does not store the off-origin return URL %s', (value) => {
    search = `returnUrl=${encodeURIComponent(value)}`;
    render(<ReturnUrlComponent />);
    expect(stored()).toBeNull();
  });

  it('stores nothing when there is no returnUrl', () => {
    search = '';
    render(<ReturnUrlComponent />);
    expect(stored()).toBeNull();
  });

  it('does not park an auth page as a destination', () => {
    search = `returnUrl=${encodeURIComponent('/auth/login')}`;
    render(<ReturnUrlComponent />);
    expect(stored()).toBeNull();
  });

  it('keeps the parked return URL when the visitor moves to an auth page without one', () => {
    search = `returnUrl=${encodeURIComponent(target)}`;
    const view = render(<ReturnUrlComponent />);
    search = '';
    view.rerender(<ReturnUrlComponent />);
    expect(stored()).toBe(target);
  });

  it('keeps the parked return URL when a provider callback page mounts', () => {
    search = `returnUrl=${encodeURIComponent(target)}`;
    render(<ReturnUrlComponent />);
    search = 'code=abc&provider=GOOGLE';
    render(<ReturnUrlComponent />);
    expect(stored()).toBe(target);
  });
});
