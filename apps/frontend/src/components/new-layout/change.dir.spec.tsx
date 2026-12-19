import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';

const cookie = vi.hoisted(() => ({ language: 'en' }));

vi.mock('react-use-cookie', () => ({
  default: () => [cookie.language],
}));

vi.mock('i18next', () => ({
  default: { resolvedLanguage: 'en' },
}));

import { ChangeDir } from './change.dir';

describe('ChangeDir', () => {
  beforeEach(() => {
    cookie.language = 'en';
    document.documentElement.removeAttribute('dir');
    document.documentElement.removeAttribute('lang');
  });

  it('synchronizes the document language with the cookie language', () => {
    cookie.language = 'fr';

    render(<ChangeDir />);

    expect(document.documentElement.getAttribute('lang')).toBe('fr');
    expect(document.documentElement.getAttribute('dir')).toBe('ltr');
  });

  it('keeps RTL direction independent of the document language', () => {
    cookie.language = 'ar';

    render(<ChangeDir />);

    expect(document.documentElement.getAttribute('lang')).toBe('ar');
    expect(document.documentElement.getAttribute('dir')).toBe('rtl');
  });

  it('falls back to English for an unsupported cookie language', () => {
    cookie.language = 'he';

    render(<ChangeDir />);

    expect(document.documentElement.getAttribute('lang')).toBe('en');
    expect(document.documentElement.getAttribute('dir')).toBe('ltr');
  });
});
