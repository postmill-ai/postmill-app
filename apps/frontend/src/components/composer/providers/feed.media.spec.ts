import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { SUPPORTED_LANGUAGES } from '@postmill-ai/helpers/translation/languages';
import {
  getValidMediaDimensions,
  serializeComposerMedia,
} from '@postmill-ai/frontend/components/composer/media';
import {
  getFeedMediaRatio,
  isFeedMediaCroppedToPortrait,
  MAX_FEED_MEDIA_RATIO,
} from './feed.media';

describe('feed media dimensions', () => {
  it('preserves valid dimensions through composer serialization', () => {
    expect(
      serializeComposerMedia({
        id: 'media-1',
        path: '/image.jpg',
        width: 1080,
        height: 1350,
        alt: 'Portrait',
      })
    ).toEqual({
      id: 'media-1',
      path: '/image.jpg',
      width: 1080,
      height: 1350,
      alt: 'Portrait',
      thumbnail: undefined,
      thumbnailTimestamp: undefined,
    });
  });

  it.each([
    { width: 0, height: 1350 },
    { width: 1080, height: 0 },
    { width: Number.NaN, height: 1350 },
    { width: 1080 },
    { height: 1350 },
  ])('omits unknown or invalid dimensions: %o', (dimensions) => {
    expect(getValidMediaDimensions(dimensions)).toEqual({});
    expect(
      serializeComposerMedia({
        id: 'media-1',
        path: '/image.jpg',
        ...dimensions,
      })
    ).not.toHaveProperty('width');
    expect(
      serializeComposerMedia({
        id: 'media-1',
        path: '/image.jpg',
        ...dimensions,
      })
    ).not.toHaveProperty('height');
  });
});

describe('feed media translations', () => {
  const localeRoot = path.resolve(
    __dirname,
    '../../../../../../libraries/react-shared-libraries/src/translation/locales'
  );
  const readCatalog = (locale: string) =>
    JSON.parse(
      fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8')
    ) as Record<string, string>;
  const placeholders = (value: string) =>
    [...value.matchAll(/{{([^}]+)}}/g)].map((match) => match[1]).sort();
  const key = 'channel_will_crop_image_to_4_5';
  const english = readCatalog('en');

  it('localizes the crop note in every supported catalog', () => {
    expect(fs.readdirSync(localeRoot).sort()).toEqual(
      [...SUPPORTED_LANGUAGES].sort()
    );
    expect(SUPPORTED_LANGUAGES).toHaveLength(16);

    for (const locale of SUPPORTED_LANGUAGES) {
      const catalog = readCatalog(locale);
      expect(catalog[key], `${locale} crop note`).toBeTruthy();
      expect(placeholders(catalog[key]), `${locale} placeholders`).toEqual(
        placeholders(english[key])
      );
      if (locale !== 'en') {
        expect(catalog[key], `${locale} is translated`).not.toBe(english[key]);
      }
    }
  });
});

describe('feed media ratio', () => {
  it('uses the landscape fallback when dimensions are unavailable', () => {
    expect(getFeedMediaRatio({})).toBe(MAX_FEED_MEDIA_RATIO);
    expect(isFeedMediaCroppedToPortrait({})).toBe(false);
  });

  it('keeps in-range landscape and 4:5 ratios unchanged', () => {
    expect(getFeedMediaRatio({ width: 1200, height: 630 })).toBe(1200 / 630);
    expect(getFeedMediaRatio({ width: 1080, height: 1350 })).toBe(0.8);
    expect(isFeedMediaCroppedToPortrait({ width: 1080, height: 1350 })).toBe(
      false
    );
  });

  it('clamps wide and tall media and identifies only the portrait crop note', () => {
    expect(getFeedMediaRatio({ width: 3000, height: 1000 })).toBe(
      MAX_FEED_MEDIA_RATIO
    );
    expect(getFeedMediaRatio({ width: 1080, height: 1920 })).toBe(0.8);
    expect(isFeedMediaCroppedToPortrait({ width: 3000, height: 1000 })).toBe(
      false
    );
    expect(isFeedMediaCroppedToPortrait({ width: 1080, height: 1920 })).toBe(
      true
    );
  });
});
