'use client';

// Browsers can throw when storage is blocked (cookies disabled, private mode,
// sandboxed embeds), so the read must stay inside the try block.
const readExplicitPreference = (): string | null => {
  try {
    if (typeof window === 'undefined') {
      return null;
    }
    return window.localStorage.getItem('isUS');
  } catch {
    return null;
  }
};

export const isUSCitizen = () => {
  const explicit = readExplicitPreference();
  const locale =
    (typeof navigator !== 'undefined' &&
      (navigator.language || navigator.languages?.[0])) ||
    '';
  const userLanguage = explicit || (locale.startsWith('en-US') ? 'US' : 'GLOBAL');
  return userLanguage === 'US';
};
