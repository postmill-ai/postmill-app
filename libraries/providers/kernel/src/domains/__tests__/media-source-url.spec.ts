import { describe, it, expect } from 'vitest';
import { resolveSourceUrl } from '../media';

describe('resolveSourceUrl', () => {
  it('prefers the request-scoped sourceUrl over saved input', () => {
    expect(
      resolveSourceUrl(
        { sourceUrl: 'https://cdn.example.test/request.png', input: { image_url: 'https://cdn.example.test/stale.png' } },
        ['image_url'],
      ),
    ).toBe('https://cdn.example.test/request.png');
  });

  it('falls back to the first populated native input field for the studio path', () => {
    expect(
      resolveSourceUrl({ input: { image: 'https://cdn.example.test/studio.png' } }, ['image_url', 'image']),
    ).toBe('https://cdn.example.test/studio.png');
  });

  it('returns undefined when neither the request nor saved input carries a source', () => {
    expect(resolveSourceUrl({ input: { duration: 5 } }, ['image_url'])).toBeUndefined();
    expect(resolveSourceUrl(undefined, ['image_url'])).toBeUndefined();
  });

  it('ignores blank values', () => {
    expect(resolveSourceUrl({ sourceUrl: '   ', input: { image_url: '' } }, ['image_url'])).toBeUndefined();
  });
});
