'use client';

import useCookie from 'react-use-cookie';
import {
  cookieName,
  fallbackLng,
} from '@postmill-ai/react/translation/i18n.config';
import { normalizeSupportedLanguage } from '@postmill-ai/helpers/translation/languages';
import i18next from 'i18next';
import { FC, useEffect } from 'react';

export const ChangeDir: FC = () => {
  const currentLanguage = i18next.resolvedLanguage || fallbackLng;
  const [cookieLanguage] = useCookie(
    cookieName,
    currentLanguage || fallbackLng
  );
  const language =
    normalizeSupportedLanguage(cookieLanguage) ||
    normalizeSupportedLanguage(currentLanguage) ||
    fallbackLng;

  useEffect(() => {
    const rtlLanguages = ['ar'];
    const dir = rtlLanguages.includes(language) ? 'rtl' : 'ltr';
    document.documentElement.setAttribute('dir', dir);
    document.documentElement.setAttribute('lang', language);
  }, [language]);

  return null;
};
