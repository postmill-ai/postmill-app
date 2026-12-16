import { expect, test } from '@playwright/test';
import { classifyPostCheckEndpoint } from './post-check-endpoint';

test('classifies direct and /api post-check endpoints by pathname', () => {
  expect(classifyPostCheckEndpoint('http://localhost:3000/posts/valid')).toBe('valid');
  expect(classifyPostCheckEndpoint('http://localhost:3000/posts/preflight')).toBe('preflight');
  expect(classifyPostCheckEndpoint('https://app.postmill.ai/api/posts/valid')).toBe('valid');
  expect(classifyPostCheckEndpoint('https://app.postmill.ai/api/posts/preflight')).toBe('preflight');
});

test('keeps direct validation and preflight captures independent', () => {
  const captured: Record<string, number> = {};
  for (const [url, status] of [
    ['http://localhost:3000/posts/valid?draft=1', 400],
    ['http://localhost:3000/posts/preflight?draft=1', 200],
  ] as const) {
    const key = classifyPostCheckEndpoint(url);
    if (key) captured[key] = status;
  }

  expect(captured).toEqual({ valid: 400, preflight: 200 });
});

test('ignores unrelated and invalid URLs', () => {
  expect(classifyPostCheckEndpoint('http://localhost:3000/posts/valid/extra')).toBeNull();
  expect(classifyPostCheckEndpoint('http://localhost:3000/posts')).toBeNull();
  expect(classifyPostCheckEndpoint('not a URL')).toBeNull();
});
