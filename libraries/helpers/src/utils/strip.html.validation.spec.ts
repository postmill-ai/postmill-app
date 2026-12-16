import { describe, it, expect } from 'vitest';
import {
  stripHtmlValidation,
  stripUnsupportedTextStyles,
} from './strip.html.validation';

describe('stripHtmlValidation', () => {
  it('decodes &amp; last so a literal &amp;nbsp; stays as &nbsp;', () => {
    expect(stripHtmlValidation('none', '&amp;nbsp;')).toBe('&nbsp;');
  });

  it('still decodes an ordinary &amp; into &', () => {
    expect(stripHtmlValidation('none', 'A &amp; B')).toBe('A & B');
  });

  it('preserves allowed tags in html mode', () => {
    expect(stripHtmlValidation('html', '<p>Hello <strong>world</strong></p>')).toBe(
      '<p>Hello <strong>world</strong></p>'
    );
  });

  it('keeps mention spans long enough for convertMention to run in html mode', () => {
    expect(
      stripHtmlValidation(
        'html',
        '<div><span data-mention-id="u-1">@user</span></div>',
        false,
        false,
        false,
        (id, name) => `@${name} (id:${id})`
      )
    ).toBe('@@user (id:u-1)');
  });

  it('converts headings to markdown', () => {
    expect(stripHtmlValidation('markdown', '<h1>Title</h1>').trim()).toBe('# Title');
  });

  it('normalizes unwrapped text', () => {
    expect(stripHtmlValidation('normal', 'plain text')).toBe('plain text');
  });

  it.each([
    ['bold', '<strong>Aa09</strong>', '𝗔𝗮𝟬𝟵'],
    ['italic', '<em>Aa09</em>', '𝘈𝘢09'],
    ['bold italic', '<strong><em>Aa09</em></strong>', '𝘼𝙖09'],
    ['script', '<span data-text-style="script">Bego</span>', 'ℬℯℊℴ'],
    ['small caps', '<span data-text-style="small-caps">Small caps Xx</span>', 'Sᴍᴀʟʟ ᴄᴀᴘꜱ Xx'],
    ['monospace', '<code>Aa09</code>', '𝙰𝚊𝟶𝟿'],
    ['underline', '<u>Aa09</u>', 'A̲a̲0̲9̲'],
    ['strikethrough', '<s>Aa09</s>', 'A̶a̶0̶9̶'],
  ])('converts %s text for normal-editor previews and publishing', (_name, mark, expected) => {
    expect(stripHtmlValidation('normal', `<p>${mark}</p>`, true)).toBe(expected);
  });

  it('converts nested styles as one composed style', () => {
    expect(
      stripHtmlValidation(
        'normal',
        '<p><strong><em>Aa</em></strong> <strong><u>Aa</u></strong> <em><s>Aa</s></em></p>',
        true
      )
    ).toBe('𝘼𝙖 𝗔̲𝗮̲ 𝘈̶𝘢̶');
  });

  it('combines custom styles with decorations', () => {
    expect(
      stripHtmlValidation(
        'normal',
        '<p><span data-text-style="script"><u>Beg</u></span> <code><s>A0</s></code></p>',
        true
      )
    ).toBe('ℬ̲ℯ̲ℊ̲ 𝙰̶𝟶̶');
  });

  it('preserves accented, non-Latin, emoji, and unmapped characters', () => {
    expect(
      stripHtmlValidation(
        'normal',
        '<p><strong>café 中文 😀</strong> <span data-text-style="script">A1é</span> <span data-text-style="small-caps">Xx1</span></p>',
        true
      )
    ).toBe('𝗰𝗮𝗳é 中文 😀 𝒜1é Xx1');
  });

  it('does not transform letters inside HTML entities', () => {
    expect(
      stripHtmlValidation(
        'normal',
        '<p><strong>&lt;&amp;&gt;</strong> <em>&quot;Hi&quot;</em></p>',
        true
      )
    ).toBe('<&> "𝘏𝘪"');
  });

  it('uses native Markdown equivalents and plain-text fallbacks', () => {
    expect(stripHtmlValidation('markdown', '<p><strong>Bold</strong></p>').trim()).toBe('**Bold**');
    expect(stripHtmlValidation('markdown', '<p><em>Italic</em></p>').trim()).toBe('*Italic*');
    expect(
      stripHtmlValidation('markdown', '<p><strong><em>Both</em></strong></p>').trim()
    ).toBe('***Both***');
    expect(stripHtmlValidation('markdown', '<p><u>Under</u></p>').trim()).toBe('__Under__');
    expect(stripHtmlValidation('markdown', '<p><s>Strike</s></p>').trim()).toBe('~~Strike~~');
    expect(stripHtmlValidation('markdown', '<p><code>Code</code></p>').trim()).toBe('`Code`');
    expect(
      stripHtmlValidation(
        'markdown',
        '<p><span data-text-style="script">Script</span> <span data-text-style="small-caps">Small</span></p>'
      ).trim()
    ).toBe('Script Small');
  });

  it('uses native HTML equivalents and plain-text fallbacks', () => {
    expect(
      stripHtmlValidation(
        'html',
        '<p><strong>Bold</strong> <em>Italic</em> <s>Strike</s> <code>Code</code> <u>Under</u> <span data-text-style="script">Script</span> <span data-text-style="small-caps">Small</span></p>'
      )
    ).toBe(
      '<p><strong>Bold</strong> <em>Italic</em> <s>Strike</s> <code>Code</code> <u>Under</u> Script Small</p>'
    );
  });

  it('matches platform UTF-16 lengths for styled characters', () => {
    expect(stripHtmlValidation('normal', '<p><strong>A</strong></p>', true)).toHaveLength(2);
    expect(stripHtmlValidation('normal', '<p><u>A</u></p>', true)).toHaveLength(2);
    expect(
      stripHtmlValidation('normal', '<p><strong><u>A</u></strong></p>', true)
    ).toHaveLength(3);
  });

  it.each([
    ['bold', '<strong>', '</strong>', '𝗦𝗮𝗹𝗲'],
    ['italic', '<em>', '</em>', '𝘚𝘢𝘭𝘦'],
    ['bold italic', '<strong><em>', '</em></strong>', '𝙎𝙖𝙡𝙚'],
    ['script', '<span data-text-style="script">', '</span>', '𝒮𝒶𝓁ℯ'],
    ['small caps', '<span data-text-style="small-caps">', '</span>', 'Sᴀʟᴇ'],
    ['monospace', '<code>', '</code>', '𝚂𝚊𝚕𝚎'],
    ['underline', '<u>', '</u>', 'S̲a̲l̲e̲'],
    ['strikethrough', '<s>', '</s>', 'S̶a̶l̶e̶'],
  ])(
    'preserves URLs, email addresses, hashtags, and mentions inside %s text',
    (_name, openingTag, closingTag, styledSale) => {
      expect(
        stripHtmlValidation(
          'normal',
          `<p>${openingTag}Sale https://example.com/a?b=1 www.example.com/shop joe.smith+news@example.co.uk #sale @postmill${closingTag}</p>`,
          true
        )
      ).toBe(
        `${styledSale} https://example.com/a?b=1 www.example.com/shop joe.smith+news@example.co.uk #sale @postmill`
      );
    }
  );

  it('preserves an email address and a neighboring mention', () => {
    expect(
      stripHtmlValidation(
        'normal',
        '<p><em>joe@example.com and @postmill</em></p>',
        true
      )
    ).toBe('joe@example.com 𝘢𝘯𝘥 @postmill');
  });

  it('does not treat www inside an ordinary word as a URL', () => {
    expect(
      stripHtmlValidation('normal', '<p><em>awww.cute</em></p>', true)
    ).toBe('𝘢𝘸𝘸𝘸.𝘤𝘶𝘵𝘦');
  });

  it('preserves functional tokens split across inline style runs', () => {
    expect(
      stripHtmlValidation(
        'normal',
        '<p>#<em>sale</em> @<strong>postmill</strong> www.<em>example.com/shop</em> joe@<em>example.com</em></p>',
        true
      )
    ).toBe('#sale @postmill www.example.com/shop joe@example.com');
  });

  it('does not join functional tokens across paragraphs', () => {
    expect(
      stripHtmlValidation('normal', '<p>#</p><p><em>sale</em></p>', true)
    ).toBe('#\n𝘴𝘢𝘭𝘦');
  });

  it('preserves functional text inside nested styles', () => {
    expect(
      stripHtmlValidation(
        'normal',
        '<p><strong><u>Sale https://example.com/shop #sale @postmill</u></strong></p>',
        true
      )
    ).toBe('𝗦̲𝗮̲𝗹̲𝗲̲ https://example.com/shop #sale @postmill');
  });

  it('keeps styled mention spans intact for mention conversion', () => {
    expect(
      stripHtmlValidation(
        'normal',
        '<p><strong><span data-mention-id="u-1">@user</span></strong></p>',
        true,
        false,
        false,
        (id, name) => `${name} (id:${id})`
      )
    ).toBe('@user (id:u-1)');
  });

  it('keeps the text before a styled mention when converting the mention', () => {
    expect(
      stripHtmlValidation(
        'normal',
        '<p><span data-text-style="script">Hello </span><span data-mention-id="u-1">@user</span> and welcome</p>',
        true,
        false,
        false,
        (id, name) => `${name} (id:${id})`
      )
    ).toBe('ℋℯ𝓁𝓁ℴ @user (id:u-1) and welcome');
    expect(
      stripHtmlValidation(
        'normal',
        '<p><em>Hello</em> <span data-mention-id="u-1">@user</span> and welcome</p>',
        true,
        false,
        false,
        (id, name) => `${name} (id:${id})`
      )
    ).toBe('𝘏𝘦𝘭𝘭𝘰 @user (id:u-1) and welcome');
  });

  it('keeps styling the text after a mention nested inside the styled range', () => {
    expect(
      stripHtmlValidation(
        'normal',
        '<p><span data-text-style="script">Hello <span data-mention-id="u-1">@user</span> and welcome</span></p>',
        true
      )
    ).toBe('ℋℯ𝓁𝓁ℴ @user 𝒶𝓃𝒹 𝓌ℯ𝓁𝒸ℴ𝓂ℯ');
  });

  it('converts a long unbroken token in bounded time', () => {
    const unbroken = 'a'.repeat(80_000);
    const started = performance.now();
    stripHtmlValidation('normal', `<p><em>${unbroken}</em></p>`, true);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('drops Script and Small caps spans for Markdown and HTML channel previews', () => {
    const html =
      '<p><span data-text-style="script">Script</span> <span data-text-style="small-caps">Small</span> <strong>Bold</strong></p>';
    expect(stripUnsupportedTextStyles(html, 'markdown')).toBe(
      '<p>Script Small <strong>Bold</strong></p>'
    );
    expect(stripUnsupportedTextStyles(html, 'html')).toBe(
      '<p>Script Small <strong>Bold</strong></p>'
    );
    expect(stripUnsupportedTextStyles(html, 'normal')).toBe(html);
  });

  it('ignores unknown custom text-style values', () => {
    expect(
      stripHtmlValidation(
        'normal',
        '<p><span data-text-style="unknown"><strong>A</strong></span></p>',
        true
      )
    ).toBe('𝗔');
  });

  it('preserves hard line breaks in normal-editor text', () => {
    expect(
      stripHtmlValidation('normal', '<p>see<br>sale<br />again</p>', true)
    ).toBe('see\nsale\nagain');
    expect(
      stripHtmlValidation('normal', '<p><strong>see<br>sale</strong></p>', true)
    ).toBe('𝘀𝗲𝗲\n𝘀𝗮𝗹𝗲');
    expect(
      stripHtmlValidation('normal', '<p><u>see<br>sale</u></p>', true)
    ).toBe('s̲e̲e̲\ns̲a̲l̲e̲');
    expect(stripHtmlValidation('normal', '<p>see<br>sale</p>')).toBe(
      'see\nsale'
    );
  });

  it('does not join functional tokens across hard line breaks', () => {
    expect(
      stripHtmlValidation(
        'normal',
        '<p>https://example.com<br>#sale<br>@postmill</p>',
        true
      )
    ).toBe('https://example.com\n#sale\n@postmill');
  });

  it('preserves hard line breaks inside normal-editor list items', () => {
    expect(
      stripHtmlValidation(
        'normal',
        '<ul><li><p>see<br>sale</p></li></ul>',
        true
      ).trim()
    ).toBe('- see\nsale');
    expect(
      stripHtmlValidation(
        'normal',
        '<ul><li><p>see<br>sale<br />again</p></li></ul>',
        true
      ).trim()
    ).toBe('- see\nsale\nagain');
    expect(
      stripHtmlValidation(
        'normal',
        '<ul><li><p><strong>see<br>sale</strong></p></li><li><p><u>a<br>b</u></p></li></ul>',
        true
      ).trim()
    ).toBe('- 𝘀𝗲𝗲\n𝘀𝗮𝗹𝗲\n- a̲\nb̲');
  });

  it('does not join list-item tokens across hard line breaks', () => {
    expect(
      stripHtmlValidation(
        'normal',
        '<ul><li><p>https://example.com<br>#sale<br>@postmill</p></li></ul>',
        true
      ).trim()
    ).toBe('- https://example.com\n#sale\n@postmill');
  });

  it('does not change hard-break handling in other editor modes', () => {
    const input = '<p>see<br>sale</p>';
    expect(stripHtmlValidation('markdown', input).trim()).toBe('seesale');
    expect(stripHtmlValidation('html', input)).toBe('<p>seesale</p>');
    expect(stripHtmlValidation('normal', input, true, false, true)).toBe(input);
  });
});
