import { describe, expect, it } from 'vitest';
import {
  extractLinks,
  extractPermissiveLinks,
  hasLinks,
  linkRegex,
  permissiveLinkRegex,
  replaceLinks,
  replacePermissiveLinks,
  stripLinks,
} from './strip.links';

describe('hasLinks', () => {
  it('detects a plain URL', () => {
    expect(hasLinks('Read https://example.com now')).toBe(true);
  });

  it('detects URLs with long top-level domains', () => {
    expect(hasLinks('Read https://example.technology/path')).toBe(true);
    expect(hasLinks('https://example.software')).toBe(true);
  });

  it('still detects URLs with short top-level domains', () => {
    expect(hasLinks('Read https://example.com/path')).toBe(true);
  });

  it('returns false when the text has no URL', () => {
    expect(hasLinks('hello world')).toBe(false);
    expect(hasLinks(undefined)).toBe(false);
  });
});

describe('stripLinks', () => {
  it('keeps a surrounding closing parenthesis and full stop', () => {
    expect(stripLinks('(https://example.com).')).toBe('().');
  });

  it('keeps the sentence full stop after a stripped trailing URL', () => {
    expect(stripLinks('Read this: https://example.com.')).toBe('Read this: .');
  });

  it.each(['.', ',', ';', ':', '!', '?', ')'])(
    'keeps trailing %s outside the removed URL',
    (punctuation) => {
      expect(stripLinks(`Read https://example.com${punctuation} now`)).toBe(
        `Read ${punctuation} now`
      );
    }
  );

  it('keeps balanced parentheses that belong to the URL', () => {
    expect(stripLinks('https://en.wikipedia.org/wiki/Foo_(bar)')).toBe('');
    expect(
      stripLinks('(https://en.wikipedia.org/wiki/Foo_(bar)).')
    ).toBe('().');
  });

  it('removes multiple URLs while keeping the punctuation between them', () => {
    expect(
      stripLinks('A https://example.com, B https://example.org; C')
    ).toBe('A , B ; C');
  });

  it('stops at punctuation that separates adjacent text', () => {
    expect(stripLinks('A https://example.com,https://example.org B')).toBe(
      'A , B'
    );
    expect(stripLinks('A https://example.com;https://example.org B')).toBe(
      'A ; B'
    );
    expect(stripLinks('Wow https://example.com!That is cool')).toBe(
      'Wow !That is cool'
    );
  });

  it('removes URLs with long top-level domains', () => {
    expect(stripLinks('Read https://example.technology/path now')).toBe(
      'Read now'
    );
    expect(stripLinks('https://example.software')).toBe('');
  });

  it('removes URLs with short top-level domains', () => {
    expect(stripLinks('Read https://example.com/path now')).toBe('Read now');
  });

  it('removes URLs with non-ASCII letters and CJK slugs', () => {
    expect(stripLinks('Read https://de.wikipedia.org/wiki/München now')).toBe(
      'Read now'
    );
    expect(stripLinks('Read https://zh.wikipedia.org/wiki/中文 now')).toBe(
      'Read now'
    );
  });

  it('removes URLs with Unicode hostnames and non-ASCII URL suffixes', () => {
    expect(stripLinks('Read https://пример.рф/путь now')).toBe('Read now');
    expect(stripLinks('Read https://example.рф/path now')).toBe('Read now');
    expect(stripLinks('Read https://例え.jp/path now')).toBe('Read now');
    expect(
      stripLinks('Read https://ru.wikipedia.org/wiki/Москва#История now')
    ).toBe('Read now');
    expect(stripLinks('Read https://example.com/page#раздел now')).toBe(
      'Read now'
    );
    expect(
      stripLinks('Read https://example.com/wiki/Category:Пример now')
    ).toBe('Read now');
    expect(stripLinks('Read https://example.com/@пользователь now')).toBe(
      'Read now'
    );
    expect(stripLinks('Read https://example.com/search?запрос now')).toBe(
      'Read now'
    );
  });

  it('keeps non-ASCII text directly after a URL', () => {
    expect(
      stripLinks('詳細はhttps://example.com/pageをご覧ください')
    ).toBe('詳細はをご覧ください');
    expect(
      stripLinks('请访问https://example.com/page查看详情')
    ).toBe('请访问查看详情');
  });

  it('keeps an emoji directly after a URL', () => {
    expect(stripLinks('Check https://example.com/page😀')).toBe('Check 😀');
  });

  it('keeps CJK punctuation directly after a URL', () => {
    expect(stripLinks('詳細はhttps://example.com/page。次')).toBe('詳細は。次');
  });

  it('keeps glued CJK prose after URL trailing delimiters', () => {
    expect(stripLinks('詳細はhttps://example.com/をご覧ください')).toBe(
      '詳細はをご覧ください'
    );
    expect(stripLinks('詳細はhttps://example.com/?をご覧ください')).toBe(
      '詳細は?をご覧ください'
    );
    expect(stripLinks('詳細はhttps://example.com/page/をご覧ください')).toBe(
      '詳細はをご覧ください'
    );
  });

  it('keeps glued Han and Hangul prose after URL trailing delimiters', () => {
    expect(stripLinks('请看https://example.com/查看详情')).toBe(
      '请看查看详情'
    );
    expect(stripLinks('请看https://example.com/?查看详情')).toBe(
      '请看?查看详情'
    );
    expect(stripLinks('详细はhttps://example.com/詳細です')).toBe(
      '详细は詳細です'
    );
    expect(stripLinks('자세한 내용 https://example.com/자세히')).toBe(
      '자세한 내용 자세히'
    );
  });

  it('removes URLs with Katakana prolonged sound marks', () => {
    expect(stripLinks('Read https://ja.wikipedia.org/wiki/ラーメン now')).toBe(
      'Read now'
    );
    expect(
      stripLinks('Read https://example.com/search?q=ラーメン now')
    ).toBe('Read now');
    expect(
      stripLinks('Read https://ja.wikipedia.org/wiki/東京タワー now')
    ).toBe('Read now');
    expect(stripLinks('Read https://ja.wikipedia.org/wiki/ﾗｰﾒﾝ now')).toBe(
      'Read now'
    );
  });

  it('keeps glued CJK prose after a CJK slug', () => {
    expect(
      stripLinks('詳細はhttps://example.com/wiki/中文をご覧ください')
    ).toBe('詳細はをご覧ください');
    expect(
      stripLinks('詳細はhttps://example.com/wiki/ラーメンをご覧ください')
    ).toBe('詳細はをご覧ください');
  });

  it('keeps glued non-Latin prose after an ASCII URL tail', () => {
    expect(stripLinks('Текст https://example.com/pageподробнее')).toBe(
      'Текст подробнее'
    );
    expect(stripLinks('ข้อความ https://example.com/pageเพิ่มเติม')).toBe(
      'ข้อความ เพิ่มเติม'
    );
  });
});

describe('extractLinks', () => {
  it('returns canonical URLs without sentence punctuation', () => {
    expect(
      extractLinks('See (https://example.com). Then https://example.org, ok')
    ).toEqual(['https://example.com', 'https://example.org']);
  });

  it('keeps balanced parentheses inside URLs', () => {
    expect(
      extractLinks('See https://en.wikipedia.org/wiki/Foo_(bar).')
    ).toEqual(['https://en.wikipedia.org/wiki/Foo_(bar)']);
  });

  it('splits adjacent URLs separated by a comma', () => {
    expect(
      extractLinks('A https://example.com,https://example.org B')
    ).toEqual(['https://example.com', 'https://example.org']);
  });

  it('does not leak the global regex state between calls', () => {
    const text = 'https://example.com and https://example.org';
    expect(extractLinks(text)).toEqual(extractLinks(text));
  });

  it('stops at non-ASCII text and emoji directly after the URL', () => {
    expect(
      extractLinks('詳細はhttps://example.com/pageをご覧ください')
    ).toEqual(['https://example.com/page']);
    expect(extractLinks('Check https://example.com/page😀')).toEqual([
      'https://example.com/page',
    ]);
  });

  it('keeps non-ASCII letters and CJK slugs inside URLs', () => {
    expect(
      extractLinks(
        'See https://de.wikipedia.org/wiki/München and https://zh.wikipedia.org/wiki/中文 now'
      )
    ).toEqual([
      'https://de.wikipedia.org/wiki/München',
      'https://zh.wikipedia.org/wiki/中文',
    ]);
  });

  it('keeps Unicode hostnames and non-ASCII URL suffixes whole', () => {
    expect(
      extractLinks(
        'See https://пример.рф/путь https://example.рф/path https://例え.jp/path now'
      )
    ).toEqual([
      'https://пример.рф/путь',
      'https://example.рф/path',
      'https://例え.jp/path',
    ]);
    expect(
      extractLinks(
        'See https://ru.wikipedia.org/wiki/Москва#История https://example.com/page#раздел now'
      )
    ).toEqual([
      'https://ru.wikipedia.org/wiki/Москва#История',
      'https://example.com/page#раздел',
    ]);
    expect(
      extractLinks(
        'See https://example.com/wiki/Category:Пример https://example.com/@пользователь https://example.com/search?запрос now'
      )
    ).toEqual([
      'https://example.com/wiki/Category:Пример',
      'https://example.com/@пользователь',
      'https://example.com/search?запрос',
    ]);
  });

  it('keeps glued CJK prose outside URLs ending in a delimiter or CJK slug', () => {
    expect(extractLinks('詳細はhttps://example.com/をご覧ください')).toEqual([
      'https://example.com/',
    ]);
    expect(extractLinks('詳細はhttps://example.com/?をご覧ください')).toEqual([
      'https://example.com/',
    ]);
    expect(
      extractLinks('詳細はhttps://example.com/page/をご覧ください')
    ).toEqual(['https://example.com/page/']);
    expect(
      extractLinks('詳細はhttps://example.com/wiki/中文をご覧ください')
    ).toEqual(['https://example.com/wiki/中文']);
  });

  it('keeps glued Han and Hangul prose outside URLs', () => {
    expect(extractLinks('请看https://example.com/查看详情')).toEqual([
      'https://example.com/',
    ]);
    expect(extractLinks('请看https://example.com/?查看详情')).toEqual([
      'https://example.com/',
    ]);
    expect(extractLinks('详细はhttps://example.com/詳細です')).toEqual([
      'https://example.com/',
    ]);
    expect(extractLinks('자세한 내용 https://example.com/자세히')).toEqual([
      'https://example.com/',
    ]);
  });

  it('keeps hiragana slugs and query values whole', () => {
    expect(
      extractLinks('See https://ja.wikipedia.org/wiki/お知らせ now')
    ).toEqual(['https://ja.wikipedia.org/wiki/お知らせ']);
    expect(
      extractLinks('See https://example.com/search?q=こんにちは now')
    ).toEqual(['https://example.com/search?q=こんにちは']);
  });

  it('keeps Katakana slugs and query values with prolonged sound marks whole', () => {
    expect(
      extractLinks('See https://ja.wikipedia.org/wiki/ラーメン now')
    ).toEqual(['https://ja.wikipedia.org/wiki/ラーメン']);
    expect(
      extractLinks('See https://example.com/search?q=ラーメン now')
    ).toEqual(['https://example.com/search?q=ラーメン']);
    expect(
      extractLinks('See https://ja.wikipedia.org/wiki/東京タワー now')
    ).toEqual(['https://ja.wikipedia.org/wiki/東京タワー']);
    expect(
      extractLinks('See https://ja.wikipedia.org/wiki/ﾗｰﾒﾝ now')
    ).toEqual(['https://ja.wikipedia.org/wiki/ﾗｰﾒﾝ']);
    expect(
      extractLinks('詳細はhttps://example.com/wiki/ラーメンをご覧ください')
    ).toEqual(['https://example.com/wiki/ラーメン']);
  });

  it('keeps glued non-Latin prose outside URLs', () => {
    expect(extractLinks('https://example.com/pageподробнее')).toEqual([
      'https://example.com/page',
    ]);
    expect(extractLinks('https://example.com/pageเพิ่มเติม')).toEqual([
      'https://example.com/page',
    ]);
    expect(extractLinks('https://ru.wikipedia.org/wiki/Москва')).toEqual([
      'https://ru.wikipedia.org/wiki/Москва',
    ]);
  });
});

describe('replaceLinks', () => {
  it('preserves the surrounding text and trailing punctuation', () => {
    expect(
      replaceLinks('Check (https://example.com).', () => 'SHORT')
    ).toBe('Check (SHORT).');
  });
});

describe('linkRegex', () => {
  it('matches the full URL for long top-level domains', () => {
    expect(
      'see https://example.technology/path?q=1 then'.match(linkRegex())?.[0]
    ).toBe('https://example.technology/path?q=1');
  });

  it.each([
    'https://de.wikipedia.org/wiki/München',
    'https://zh.wikipedia.org/wiki/中文',
    'https://ja.wikipedia.org/wiki/東京_(city)',
    'https://ja.wikipedia.org/wiki/お知らせ',
    'https://example.com/search?q=こんにちは',
    'https://ja.wikipedia.org/wiki/ラーメン',
    'https://example.com/search?q=ラーメン',
    'https://ja.wikipedia.org/wiki/東京タワー',
    'https://ja.wikipedia.org/wiki/ﾗｰﾒﾝ',
    'https://пример.рф/путь',
    'https://example.рф/path',
    'https://例え.jp/path',
    'https://ru.wikipedia.org/wiki/Москва#История',
    'https://example.com/page#раздел',
    'https://example.com/wiki/Category:Пример',
    'https://example.com/@пользователь',
    'https://example.com/search?запрос',
  ])('matches %s whole in both link patterns', (url) => {
    expect(`see ${url} then`.match(linkRegex())?.[0]).toBe(url);
    expect(`see ${url} then`.match(permissiveLinkRegex())?.[0]).toBe(url);
  });

  it('returns a fresh global regex on every call', () => {
    const first = linkRegex();
    const second = linkRegex();
    expect(first).not.toBe(second);
    expect(first.global).toBe(true);
  });
});

describe('permissive links', () => {
  it('keeps internal comma, semicolon, and exclamation marks', () => {
    expect(
      extractPermissiveLinks(
        'See https://example.com/items?ids=1,2 and https://example.com/path;jsessionid=abc and https://example.com/wow!great.'
      )
    ).toEqual([
      'https://example.com/items?ids=1,2',
      'https://example.com/path;jsessionid=abc',
      'https://example.com/wow!great',
    ]);
  });

  it('still trims trailing sentence punctuation and keeps balanced brackets', () => {
    expect(
      extractPermissiveLinks(
        'Check (https://example.com/items?ids=1,2). Also https://en.wikipedia.org/wiki/Foo_(bar)!'
      )
    ).toEqual([
      'https://example.com/items?ids=1,2',
      'https://en.wikipedia.org/wiki/Foo_(bar)',
    ]);
  });

  it('splits adjacent URLs separated by punctuation', () => {
    expect(
      extractPermissiveLinks(
        'A https://example.com,https://example.org;https://example.net!https://example.edu B'
      )
    ).toEqual([
      'https://example.com',
      'https://example.org',
      'https://example.net',
      'https://example.edu',
    ]);
  });

  it('replaces URLs without losing internal or surrounding punctuation', () => {
    expect(
      replacePermissiveLinks(
        'Check (https://example.com/items?ids=1,2;sort=asc!fast).',
        () => 'SHORT'
      )
    ).toBe('Check (SHORT).');
  });

  it('stops at non-ASCII text and emoji directly after the URL', () => {
    expect(
      extractPermissiveLinks('詳細はhttps://example.com/pageをご覧ください')
    ).toEqual(['https://example.com/page']);
    expect(extractPermissiveLinks('Check https://example.com/page😀')).toEqual(
      ['https://example.com/page']
    );
  });

  it('keeps non-ASCII letters and CJK slugs inside URLs', () => {
    expect(
      extractPermissiveLinks(
        'See https://de.wikipedia.org/wiki/München and https://zh.wikipedia.org/wiki/中文 now'
      )
    ).toEqual([
      'https://de.wikipedia.org/wiki/München',
      'https://zh.wikipedia.org/wiki/中文',
    ]);
  });

  it('keeps Unicode hostnames and non-ASCII URL suffixes whole', () => {
    expect(
      extractPermissiveLinks(
        'See https://пример.рф/путь https://example.рф/path https://例え.jp/path now'
      )
    ).toEqual([
      'https://пример.рф/путь',
      'https://example.рф/path',
      'https://例え.jp/path',
    ]);
    expect(
      extractPermissiveLinks(
        'See https://ru.wikipedia.org/wiki/Москва#История https://example.com/page#раздел now'
      )
    ).toEqual([
      'https://ru.wikipedia.org/wiki/Москва#История',
      'https://example.com/page#раздел',
    ]);
    expect(
      extractPermissiveLinks(
        'See https://example.com/wiki/Category:Пример https://example.com/@пользователь https://example.com/search?запрос now'
      )
    ).toEqual([
      'https://example.com/wiki/Category:Пример',
      'https://example.com/@пользователь',
      'https://example.com/search?запрос',
    ]);
  });

  it('keeps glued CJK prose outside URLs ending in a delimiter or CJK slug', () => {
    expect(
      extractPermissiveLinks('詳細はhttps://example.com/をご覧ください')
    ).toEqual(['https://example.com/']);
    expect(
      extractPermissiveLinks('詳細はhttps://example.com/?をご覧ください')
    ).toEqual(['https://example.com/']);
    expect(
      extractPermissiveLinks('詳細はhttps://example.com/page/をご覧ください')
    ).toEqual(['https://example.com/page/']);
    expect(
      extractPermissiveLinks(
        '詳細はhttps://example.com/wiki/中文をご覧ください'
      )
    ).toEqual(['https://example.com/wiki/中文']);
  });

  it('keeps glued Han and Hangul prose outside URLs', () => {
    expect(extractPermissiveLinks('请看https://example.com/查看详情')).toEqual([
      'https://example.com/',
    ]);
    expect(extractPermissiveLinks('请看https://example.com/?查看详情')).toEqual([
      'https://example.com/',
    ]);
    expect(extractPermissiveLinks('详细はhttps://example.com/詳細です')).toEqual([
      'https://example.com/',
    ]);
    expect(
      extractPermissiveLinks('자세한 내용 https://example.com/자세히')
    ).toEqual(['https://example.com/']);
  });

  it('keeps hiragana slugs and query values whole', () => {
    expect(
      extractPermissiveLinks('See https://ja.wikipedia.org/wiki/お知らせ now')
    ).toEqual(['https://ja.wikipedia.org/wiki/お知らせ']);
    expect(
      extractPermissiveLinks('See https://example.com/search?q=こんにちは now')
    ).toEqual(['https://example.com/search?q=こんにちは']);
  });

  it('keeps Katakana slugs and query values with prolonged sound marks whole', () => {
    expect(
      extractPermissiveLinks('See https://ja.wikipedia.org/wiki/ラーメン now')
    ).toEqual(['https://ja.wikipedia.org/wiki/ラーメン']);
    expect(
      extractPermissiveLinks(
        'See https://example.com/search?q=ラーメン now'
      )
    ).toEqual(['https://example.com/search?q=ラーメン']);
    expect(
      extractPermissiveLinks(
        'See https://ja.wikipedia.org/wiki/東京タワー now'
      )
    ).toEqual(['https://ja.wikipedia.org/wiki/東京タワー']);
    expect(
      extractPermissiveLinks('See https://ja.wikipedia.org/wiki/ﾗｰﾒﾝ now')
    ).toEqual(['https://ja.wikipedia.org/wiki/ﾗｰﾒﾝ']);
    expect(
      extractPermissiveLinks(
        '詳細はhttps://example.com/wiki/ラーメンをご覧ください'
      )
    ).toEqual(['https://example.com/wiki/ラーメン']);
  });

  it('keeps glued non-Latin prose outside URLs', () => {
    expect(
      extractPermissiveLinks('https://example.com/pageподробнее')
    ).toEqual(['https://example.com/page']);
    expect(extractPermissiveLinks('https://example.com/pageเพิ่มเติม')).toEqual(
      ['https://example.com/page']
    );
    expect(
      extractPermissiveLinks('https://ru.wikipedia.org/wiki/Москва')
    ).toEqual(['https://ru.wikipedia.org/wiki/Москва']);
  });

  it('returns a fresh global permissive regex on every call', () => {
    const first = permissiveLinkRegex();
    const second = permissiveLinkRegex();
    expect(first).not.toBe(second);
    expect(first.global).toBe(true);
  });
});

describe('ReDoS safety', () => {
  it('handles a large adversarial URL candidate without catastrophic backtracking', () => {
    const adversarial =
      'https://' + '.'.repeat(50_000) + 'a'.repeat(100_000) + '_';
    const startedAt = Date.now();

    expect(extractLinks(adversarial)).toHaveLength(1);

    expect(Date.now() - startedAt).toBeLessThan(1000);
  });

  it('handles a large non-ASCII adversarial URL candidate without catastrophic backtracking', () => {
    const adversarial =
      'https://example.com/wiki/' +
      '東'.repeat(50_000) +
      '😀' +
      'a'.repeat(100_000);
    const startedAt = Date.now();

    expect(extractLinks(adversarial)).toEqual([
      'https://example.com/wiki/' + '東'.repeat(50_000),
    ]);
    expect(extractPermissiveLinks(adversarial)).toEqual([
      'https://example.com/wiki/' + '東'.repeat(50_000),
    ]);

    expect(Date.now() - startedAt).toBeLessThan(1000);
  });
});
