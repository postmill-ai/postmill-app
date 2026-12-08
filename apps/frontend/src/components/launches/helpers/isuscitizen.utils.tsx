'use client';
import { storageGet } from '@postmill-ai/frontend/lib/safe-storage';
export const isUSCitizen = () => {
  const userLanguage = storageGet('local', 'isUS') || ((navigator.language || navigator.languages[0]).startsWith('en-US') ? 'US' : 'GLOBAL');
  return userLanguage === 'US';
};
