'use client';
import { storageGet, storageRemove, storageSet } from '@postmill-ai/frontend/lib/safe-storage';
export const isUSCitizen = () => {
  const userLanguage = storageGet(localStorage, 'isUS') || ((navigator.language || navigator.languages[0]).startsWith('en-US') ? 'US' : 'GLOBAL');
  return userLanguage === 'US';
};
