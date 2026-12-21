import { describe, expect, it } from 'vitest';
import { postPreviewText } from './post-preview';

describe('postPreviewText', () => {
  it('turns stored editor HTML into a plain one-line preview', () => {
    expect(postPreviewText('<p>Our winter blend &amp; more</p><p>Back on the shelf.</p>')).toBe(
      'Our winter blend & more Back on the shelf.'
    );
  });

  it('strips before cutting, so no half tag is left behind', () => {
    const html = `<p>${'a'.repeat(10)}</p><p><strong>${'b'.repeat(10)}</strong></p>`;
    expect(postPreviewText(html, 15)).toBe(`${'a'.repeat(10)} ${'b'.repeat(4)}`);
  });

  it('returns an empty string for missing content', () => {
    expect(postPreviewText(null)).toBe('');
    expect(postPreviewText(undefined)).toBe('');
  });
});
