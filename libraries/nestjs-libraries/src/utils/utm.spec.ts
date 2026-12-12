import { describe, expect, it } from 'vitest';
import { appendUtmToUrl } from '@postmill-ai/nestjs-libraries/utils/utm';

const utm = 'utm_campaign=my-campaign&utm_source=x&utm_medium=social';

describe('appendUtmToUrl', () => {
  it('adds the query string before a fragment and preserves the fragment', () => {
    expect(appendUtmToUrl('https://example.com/guide#install', utm)).toBe(
      `https://example.com/guide?${utm}#install`
    );
  });

  it('appends to an existing query before the fragment', () => {
    expect(appendUtmToUrl('https://example.com/guide?page=2#install', utm)).toBe(
      `https://example.com/guide?page=2&${utm}#install`
    );
  });

  it('treats a bare trailing question mark as an open query string', () => {
    expect(appendUtmToUrl('https://example.com/guide?#install', utm)).toBe(
      `https://example.com/guide?${utm}#install`
    );
  });

  it('leaves a URL that already has a genuine utm_campaign query parameter unchanged', () => {
    const tagged = 'https://example.com/guide?utm_campaign=existing&page=2#install';
    expect(appendUtmToUrl(tagged, utm)).toBe(tagged);
  });

  it('does not mistake utm_campaign in the fragment for a query parameter', () => {
    expect(
      appendUtmToUrl('https://example.com/guide#install?utm_campaign=existing', utm)
    ).toBe(`https://example.com/guide?${utm}#install?utm_campaign=existing`);
  });

  it('does not mistake utm_campaign in the path for a query parameter', () => {
    expect(appendUtmToUrl('https://example.com/blog/utm_campaign-guide', utm)).toBe(
      `https://example.com/blog/utm_campaign-guide?${utm}`
    );
  });

  it('does not mistake an unrelated parameter containing utm_campaign for a query parameter', () => {
    expect(appendUtmToUrl('https://example.com/guide?notutm_campaign=1', utm)).toBe(
      `https://example.com/guide?notutm_campaign=1&${utm}`
    );
  });

  it('recognises an encoded utm_campaign query parameter', () => {
    const tagged = 'https://example.com/guide?utm%5Fcampaign=existing';
    expect(appendUtmToUrl(tagged, utm)).toBe(tagged);
  });

  it('recognises utm_campaign after an HTML-escaped ampersand (re-saved post HTML)', () => {
    const tagged = 'https://www.youtube.com/watch?v=abc&amp;utm_campaign=existing&amp;utm_medium=social';
    expect(appendUtmToUrl(tagged, utm)).toBe(tagged);
    expect(appendUtmToUrl(`${tagged}).`, utm)).toBe(`${tagged}).`);
    expect(appendUtmToUrl('https://example.com/promo?ref=news&amp;page=2!', utm)).toBe(
      `https://example.com/promo?ref=news&amp;page=2&${utm}!`
    );
  });

  it('keeps sentence punctuation after the tagged URL', () => {
    expect(appendUtmToUrl('https://example.com/promo.', utm)).toBe(
      `https://example.com/promo?${utm}.`
    );
    expect(appendUtmToUrl('https://example.com/promo,', utm)).toBe(
      `https://example.com/promo?${utm},`
    );
    expect(appendUtmToUrl('https://example.com/promo!', utm)).toBe(
      `https://example.com/promo?${utm}!`
    );
    expect(appendUtmToUrl('https://example.com/promo?', utm)).toBe(
      `https://example.com/promo?${utm}?`
    );
    expect(appendUtmToUrl('https://example.com/promo)', utm)).toBe(
      `https://example.com/promo?${utm})`
    );
    expect(appendUtmToUrl('https://example.com/promo).', utm)).toBe(
      `https://example.com/promo?${utm}).`
    );
  });

  it('keeps balanced URL parentheses inside the destination', () => {
    expect(appendUtmToUrl('https://en.wikipedia.org/wiki/Mercury_(planet)', utm)).toBe(
      `https://en.wikipedia.org/wiki/Mercury_(planet)?${utm}`
    );
    expect(appendUtmToUrl('https://en.wikipedia.org/wiki/Mercury_(planet)).', utm)).toBe(
      `https://en.wikipedia.org/wiki/Mercury_(planet)?${utm}).`
    );
  });

  it('keeps sentence punctuation outside an existing query string', () => {
    expect(appendUtmToUrl('https://example.com/promo?ref=news.', utm)).toBe(
      `https://example.com/promo?ref=news&${utm}.`
    );
    expect(appendUtmToUrl('https://example.com/promo?ref=news?', utm)).toBe(
      `https://example.com/promo?ref=news&${utm}?`
    );
  });

  it('keeps sentence punctuation when the URL is already tagged', () => {
    const tagged = 'https://example.com/guide?utm_campaign=existing.';
    expect(appendUtmToUrl(tagged, utm)).toBe(tagged);
  });
});
