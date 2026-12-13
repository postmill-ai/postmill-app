import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import {
  ChannelIdentity,
  formatChannelCompactLabel,
} from './channel-identity';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback ?? key,
}));

describe('ChannelIdentity', () => {
  it('renders the platform before the account name', () => {
    render(
      <ChannelIdentity
        identifier="x"
        providerName="X"
        accountName="Postmill AI"
      />
    );

    const platform = screen.getByText('X');
    const account = screen.getByText('Postmill AI');
    expect(
      platform.compareDocumentPosition(account) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(screen.getByAltText('X')).toBeTruthy();
  });

  it('distinguishes same-named accounts in compact form', () => {
    render(
      <>
        <ChannelIdentity
          variant="compact"
          identifier="instagram"
          providerName="Instagram"
          accountName="Postmill AI"
        />
        <ChannelIdentity
          variant="compact"
          identifier="x"
          providerName="X"
          accountName="Postmill AI"
        />
      </>
    );

    expect(screen.getByText('Instagram · Postmill AI')).toBeTruthy();
    expect(screen.getByText('X · Postmill AI')).toBeTruthy();
  });

  it('uses an unavailable-platform fallback instead of a raw identifier', () => {
    render(
      <ChannelIdentity
        identifier="removed-provider"
        accountName="Postmill AI"
      />
    );

    expect(screen.getByText('Unavailable platform')).toBeTruthy();
    expect(screen.queryByText('removed-provider')).toBeNull();
  });
});

describe('formatChannelCompactLabel', () => {
  it('includes the account only when requested', () => {
    const channel = { providerName: 'Instagram', accountName: 'Postmill AI' };
    expect(formatChannelCompactLabel(channel)).toBe('Instagram · Postmill AI');
    expect(formatChannelCompactLabel(channel, false)).toBe('Instagram');
  });
});

describe('ChannelIdentity translations', () => {
  it('provides localized fallbacks in every catalog', () => {
    const localeRoot = path.resolve(
      __dirname,
      '../../../../../libraries/react-shared-libraries/src/translation/locales'
    );
    const locales = [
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
    ];
    const readCatalog = (locale: string) =>
      JSON.parse(
        fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8')
      ) as Record<string, string>;
    const english = readCatalog('en');
    const keys = ['unavailable_platform', 'unnamed_channel'];

    expect(fs.readdirSync(localeRoot).sort()).toEqual(locales);

    for (const locale of locales) {
      const catalog = readCatalog(locale);
      for (const key of keys) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        if (locale !== 'en') {
          expect(catalog[key], `${locale} ${key} is translated`).not.toBe(
            english[key]
          );
        }
      }
    }
  });
});
