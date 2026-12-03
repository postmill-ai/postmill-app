import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { proxy } from './proxy';

const savedEnv = { ...process.env };

beforeEach(() => {
  process.env.BACKEND_INTERNAL_URL = 'http://backend.internal:3000/';
});

afterEach(() => {
  process.env = { ...savedEnv };
});

describe('proxy federation discovery', () => {
  it('rewrites only discovery to the internal backend without a login redirect', async () => {
    const response = await proxy(
      new NextRequest(
        'https://app.example.com/.well-known/postmill-identity?source=store'
      )
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get('x-middleware-rewrite')).toBe(
      'http://backend.internal:3000/.well-known/postmill-identity?source=store'
    );
  });

  it.each([
    '/.well-known/postmill-identity/other',
    '/dashboard',
  ])('keeps the generic unauthenticated redirect for %s', async (pathname) => {
    const response = await proxy(
      new NextRequest(`https://app.example.com${pathname}`)
    );

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('https://app.example.com/auth');
    expect(response.headers.get('x-middleware-rewrite')).toBeNull();
  });

  it('preserves the cold OAuth consent destination through login', async () => {
    const target =
      '/oauth/authorize?client=federation&redirect_uri=https%3A%2F%2Ftemplates.postmill.ai%2Fauth%2Fcallback%2Fpostmill&state=state-1';
    const response = await proxy(
      new NextRequest(`https://app.example.com${target}`)
    );
    const location = new URL(response.headers.get('location')!);

    expect(response.status).toBe(307);
    expect(location.origin).toBe('https://app.example.com');
    expect(location.pathname).toBe('/auth/login');
    expect(location.searchParams.get('returnUrl')).toBe(target);
  });

  it('does not leak the internal Next.js origin into the OAuth return URL', async () => {
    const target = '/oauth/authorize?client=federation&state=state-1';
    const response = await proxy(
      new NextRequest(`https://localhost:4200${target}`)
    );
    const location = new URL(response.headers.get('location')!);
    const returnUrl = location.searchParams.get('returnUrl');

    expect(returnUrl).toBe(target);
    expect(returnUrl).not.toContain('localhost');
  });
});
