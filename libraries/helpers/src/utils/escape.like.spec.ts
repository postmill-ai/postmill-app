import { describe, expect, it } from 'vitest';
import { escapeLikePattern } from './escape.like';

describe('escapeLikePattern', () => {
  it('leaves an ordinary value unchanged', () => {
    expect(escapeLikePattern('Bob@Example.com')).toBe('Bob@Example.com');
  });

  it('escapes percent, underscore, and backslash', () => {
    expect(escapeLikePattern('%@example.com')).toBe('\\%@example.com');
    expect(escapeLikePattern('a_c@example.com')).toBe('a\\_c@example.com');
    expect(escapeLikePattern('a\\b@example.com')).toBe('a\\\\b@example.com');
  });

  it('escapes every metacharacter in a mixed value', () => {
    expect(escapeLikePattern('a%b_c\\d@example.com')).toBe(
      'a\\%b\\_c\\\\d@example.com',
    );
  });
});
