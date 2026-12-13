'use client';
import { storageGet } from '@postmill-ai/frontend/lib/safe-storage';
export const isUSCitizen = () => {
  const explicit = storageGet('local', 'isUS');
  const locale =
    (typeof navigator !== 'undefined' &&
      (navigator.language || navigator.languages?.[0])) ||
    '';
  const userLanguage = explicit || (locale.startsWith('en-US') ? 'US' : 'GLOBAL');
  return userLanguage === 'US';
};
