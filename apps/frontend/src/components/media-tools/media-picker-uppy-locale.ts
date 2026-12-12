import type { UppyOptions } from '@uppy/core';
import arSA from '@uppy/locales/lib/ar_SA.js';
import deDE from '@uppy/locales/lib/de_DE.js';
import enUS from '@uppy/locales/lib/en_US.js';
import esES from '@uppy/locales/lib/es_ES.js';
import frFR from '@uppy/locales/lib/fr_FR.js';
import idID from '@uppy/locales/lib/id_ID.js';
import itIT from '@uppy/locales/lib/it_IT.js';
import jaJP from '@uppy/locales/lib/ja_JP.js';
import koKR from '@uppy/locales/lib/ko_KR.js';
import nlNL from '@uppy/locales/lib/nl_NL.js';
import plPL from '@uppy/locales/lib/pl_PL.js';
import ptBR from '@uppy/locales/lib/pt_BR.js';
import ruRU from '@uppy/locales/lib/ru_RU.js';
import trTR from '@uppy/locales/lib/tr_TR.js';
import viVN from '@uppy/locales/lib/vi_VN.js';
import zhCN from '@uppy/locales/lib/zh_CN.js';
import {
  normalizeSupportedLanguage,
  type SupportedLanguage,
} from '@postmill-ai/helpers/translation/languages';

type UppyLocale = NonNullable<UppyOptions<any, any>['locale']>;

const MEDIA_PICKER_UPPY_LOCALES: Record<SupportedLanguage, UppyLocale> = {
  en: enUS,
  ru: ruRU,
  zh: zhCN,
  fr: frFR,
  es: esES,
  pt: ptBR,
  de: deDE,
  it: itIT,
  ja: jaJP,
  ko: koKR,
  ar: arSA,
  tr: trTR,
  vi: viVN,
  nl: nlNL,
  id: idID,
  pl: plPL,
};

export const getMediaPickerUppyLocale = (language: unknown): UppyLocale =>
  MEDIA_PICKER_UPPY_LOCALES[normalizeSupportedLanguage(language) || 'en'];
