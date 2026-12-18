import { expect, test } from '@playwright/test';
import { isLoopbackBaseURL } from './local-base-url';

test('recognizes the no-env local Playwright baseURL as loopback', () => {
  expect(isLoopbackBaseURL('http://localhost:4200')).toBe(true);
});

test('recognizes explicit loopback IPv4 and IPv6 baseURLs', () => {
  expect(isLoopbackBaseURL('http://127.0.0.1:4200')).toBe(true);
  expect(isLoopbackBaseURL('http://[::1]:4200')).toBe(true);
});

test('does not enable local mutations for remote, missing, or invalid baseURLs', () => {
  expect(isLoopbackBaseURL('https://app.postmill.ai')).toBe(false);
  expect(isLoopbackBaseURL(undefined)).toBe(false);
  expect(isLoopbackBaseURL('not a URL')).toBe(false);
});
