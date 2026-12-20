'use client';
import { FC, useEffect, useState } from 'react';
import { useTranslationSettings } from '@postmill-ai/react/translation/get.transation.service.client';
import { fallbackLng } from '@postmill-ai/react/translation/i18n.config';
import { normalizeSupportedLanguage } from '@postmill-ai/helpers/translation/languages';

const resolveLanguage = (language: string | undefined) =>
  normalizeSupportedLanguage(language) || fallbackLng;

export const HtmlComponent: FC = () => {
  const settings = useTranslationSettings();
  const [dir, setDir] = useState(settings.dir());
  const [language, setLanguage] = useState(
    resolveLanguage(settings.resolvedLanguage)
  );

  useEffect(() => {
    const handler = (lng: string) => {
      setDir(settings.dir());
      setLanguage(resolveLanguage(lng));
    };
    settings.on('languageChanged', handler);

    return () => {
      settings.off('languageChanged', handler);
    };
  }, [settings]);

  useEffect(() => {
    const htmlElement = document.querySelector('html');
    if (htmlElement) {
      htmlElement.setAttribute('dir', dir);
      htmlElement.setAttribute('lang', language);
    }
  }, [dir, language]);

  return null;
};
