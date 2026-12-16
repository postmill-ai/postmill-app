import { describe, it, expect } from 'vitest';
import { escapeHtml } from './escape.html';

describe('escapeHtml', () => {
  it('escapes every character that can open markup or an attribute', () => {
    expect(escapeHtml(`<img src="https://attacker.example/pixel"> & 'quoted'`)).toBe(
      '&lt;img src=&quot;https://attacker.example/pixel&quot;&gt; &amp; &#39;quoted&#39;'
    );
  });

  it('escapes ampersands before the entities it introduces', () => {
    expect(escapeHtml('&lt;already&gt;')).toBe('&amp;lt;already&amp;gt;');
  });

  it('leaves plain text and unicode untouched', () => {
    expect(escapeHtml('Acme — Ünïcode & Co.')).toBe(
      'Acme — Ünïcode &amp; Co.'
    );
  });

  it('returns an empty string for nullish input', () => {
    expect(escapeHtml(undefined)).toBe('');
    expect(escapeHtml(null)).toBe('');
  });
});
