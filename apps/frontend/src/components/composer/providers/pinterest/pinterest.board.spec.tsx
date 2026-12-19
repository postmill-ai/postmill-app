import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { FormProvider, useForm } from 'react-hook-form';
import i18next, { type i18n } from 'i18next';
import { PinterestBoard } from './pinterest.board';

const get = vi.hoisted(() => vi.fn());
const translation = vi.hoisted(() => ({ instance: null as unknown }));

vi.mock(
  '@postmill-ai/frontend/components/launches/helpers/use.custom.provider.function',
  () => ({
    useCustomProviderFunction: () => ({ get }),
  }),
);

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (key: string, fallback: string): string =>
      (translation.instance as i18n).t(key, { defaultValue: fallback }),
}));

const localeRoot = path.resolve(
  __dirname,
  '../../../../../../../libraries/react-shared-libraries/src/translation/locales',
);

const LOCALES = [
  'ar',
  'de',
  'en',
  'es',
  'fr',
  'id',
  'it',
  'ja',
  'ko',
  'nl',
  'pl',
  'pt',
  'ru',
  'tr',
  'vi',
  'zh',
] as const;

const readCatalog = (locale: string): Record<string, string> =>
  JSON.parse(
    fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8'),
  );

const catalogs = Object.fromEntries(
  LOCALES.map((locale) => [locale, readCatalog(locale)]),
) as Record<(typeof LOCALES)[number], Record<string, string>>;

const instances = Object.fromEntries(
  LOCALES.map((locale) => [locale, i18next.createInstance()]),
) as Record<(typeof LOCALES)[number], i18n>;

beforeAll(async () => {
  for (const locale of LOCALES) {
    await instances[locale].init({
      lng: locale,
      fallbackLng: 'en',
      defaultNS: 'translation',
      resources: { [locale]: { translation: catalogs[locale] } },
    });
  }
});

const TestBoard = () => {
  const form = useForm();
  return (
    <FormProvider {...form}>
      <PinterestBoard name="board" onChange={vi.fn()} />
    </FormProvider>
  );
};

describe('PinterestBoard', () => {
  afterEach(() => {
    cleanup();
    get.mockReset();
    translation.instance = instances.en;
  });

  it('renders the empty state in every catalog', async () => {
    get.mockResolvedValue([]);

    for (const locale of LOCALES) {
      translation.instance = instances[locale];
      render(<TestBoard />);

      const translated = catalogs[locale].no_boards_found_create_first;
      expect(translated, `${locale} is missing the key`).toBeTruthy();
      if (locale !== 'en') {
        expect(translated, `${locale} is still English`).not.toBe(
          catalogs.en.no_boards_found_create_first,
        );
      }

      await waitFor(() => expect(screen.getByText(translated)).toBeTruthy());
      cleanup();
    }
  });

  it('renders nothing while the initial board list is loading', async () => {
    let resolveBoards: (value: unknown[]) => void = () => {};
    get.mockReturnValue(
      new Promise((resolve) => {
        resolveBoards = resolve;
      }),
    );
    translation.instance = instances.en;

    render(<TestBoard />);

    expect(
      screen.queryByText('No boards found, you have to create a board first'),
    ).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();

    resolveBoards([]);
    await waitFor(() =>
      expect(
        screen.getByText(catalogs.en.no_boards_found_create_first),
      ).toBeTruthy(),
    );
  });

  it('shows the localized message instead of the English fallback', async () => {
    get.mockResolvedValue([]);
    translation.instance = instances.fr;

    render(<TestBoard />);

    await waitFor(() =>
      expect(
        screen.getByText(catalogs.fr.no_boards_found_create_first),
      ).toBeTruthy(),
    );
    expect(
      screen.queryByText('No boards found, you have to create a board first'),
    ).toBeNull();
  });
});
