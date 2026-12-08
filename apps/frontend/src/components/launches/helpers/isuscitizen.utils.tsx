'use client';
export const isUSCitizen = () => {
  const explicit =
    typeof window !== 'undefined' ? localStorage?.getItem('isUS') : null;
  const locale =
    (typeof navigator !== 'undefined' &&
      (navigator.language || navigator.languages?.[0])) ||
    '';
  const userLanguage = explicit || (locale.startsWith('en-US') ? 'US' : 'GLOBAL');
  return userLanguage === 'US';
};
