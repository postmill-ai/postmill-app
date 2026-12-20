import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';

type LanguageHandler = (language: string) => void;

const settings = vi.hoisted(() => {
  let handler: LanguageHandler | undefined;

  const api = {
    resolvedLanguage: 'en',
    dir: () => (api.resolvedLanguage === 'ar' ? 'rtl' : 'ltr'),
    on: vi.fn((_event: string, next: LanguageHandler) => {
      handler = next;
    }),
    off: vi.fn(() => {
      handler = undefined;
    }),
    changeLanguage: (language: string) => {
      api.resolvedLanguage = language;
      handler?.(language);
    },
  };

  return api;
});

vi.mock(
  '@postmill-ai/react/translation/get.transation.service.client',
  () => ({
    useTranslationSettings: () => settings,
  })
);

import { HtmlComponent } from './html.component';

describe('HtmlComponent', () => {
  beforeEach(() => {
    settings.resolvedLanguage = 'en';
    vi.clearAllMocks();
    document.documentElement.removeAttribute('dir');
    document.documentElement.removeAttribute('lang');
  });

  it('synchronizes the document language and direction on mount', () => {
    render(<HtmlComponent />);

    expect(document.documentElement.getAttribute('lang')).toBe('en');
    expect(document.documentElement.getAttribute('dir')).toBe('ltr');
  });

  it('keeps language and direction synchronized after an in-place change', () => {
    render(<HtmlComponent />);

    act(() => settings.changeLanguage('ar'));

    expect(document.documentElement.getAttribute('lang')).toBe('ar');
    expect(document.documentElement.getAttribute('dir')).toBe('rtl');
  });

  it('coerces regional language tags to a supported base language', () => {
    render(<HtmlComponent />);

    act(() => settings.changeLanguage('fr-CA'));

    expect(document.documentElement.getAttribute('lang')).toBe('fr');
    expect(document.documentElement.getAttribute('dir')).toBe('ltr');
  });
});
