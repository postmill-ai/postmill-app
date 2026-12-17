import { describe, it, expect } from 'vitest';
import { decodeHtmlEntities, htmlToText } from './html.to.text';

describe('decodeHtmlEntities', () => {
  it('decodes named and numeric entities', () => {
    expect(decodeHtmlEntities('&gt;&amp;&#39;&#x27;')).toBe(">&''");
  });

  it('decodes every named entity, not just the common handful', () => {
    expect(decodeHtmlEntities('caf&eacute; &mdash; &copy; &ThickSpace;')).toBe(
      'café — © \u205f\u200a'
    );
  });

  it('decodes decimal and hex numeric references', () => {
    expect(decodeHtmlEntities('&#8212; &#x2014; &#X2014;')).toBe('— — —');
  });

  it('decodes exactly once so escaped markup stays literal text', () => {
    expect(decodeHtmlEntities('&amp;lt;b&amp;gt;')).toBe('&lt;b&gt;');
    expect(decodeHtmlEntities('&amp;lt;script&amp;gt;')).toBe(
      '&lt;script&gt;'
    );
  });

  it('leaves unknown entities intact', () => {
    expect(decodeHtmlEntities('&unknown;')).toBe('&unknown;');
  });

  it('leaves entities without a semicolon intact', () => {
    expect(decodeHtmlEntities('a &amp b &copy')).toBe('a &amp b &copy');
  });
});

describe('htmlToText', () => {
  it('converts breaks and block closers to newlines and strips tags', () => {
    expect(htmlToText('<p>one<br>two</p><p>three</p>')).toBe(
      'one\ntwo\nthree'
    );
  });

  it('keeps the real href for truncated anchors', () => {
    expect(
      htmlToText(
        '<a href="https://example.com/very/long/path">example.com/very/lo…</a>'
      )
    ).toBe('https://example.com/very/long/path');
  });

  it('keeps the label for mention anchors', () => {
    expect(
      htmlToText('<a href="https://social/@user" class="u-url mention">@user</a>')
    ).toBe('@user');
  });

  it('requires a closed class quote for mention and emoji classes', () => {
    expect(
      htmlToText('<a href="https://example.com/post" class="mention>@user</a>')
    ).toBe('https://example.com/post');
    expect(htmlToText('<img alt=":)" class="emoji>')).toBe('');
    expect(htmlToText('<img alt=":)" class="emoji">')).toBe(':)');
  });

  it('handles unterminated quoted class attributes without quadratic blow-up', () => {
    const anchor = `<a class="${'mention'.repeat(15_000)}>x</a>`;
    const image = `<img class="${'emoji'.repeat(20_000)}>`;

    const start = performance.now();
    expect(htmlToText(anchor)).toBe('x');
    expect(htmlToText(image)).toBe('');
    expect(performance.now() - start).toBeLessThan(500);
  });

  it('preserves anchor labels when asked, falling back to the href', () => {
    expect(
      htmlToText(
        '<p>See <a href="https://example.com/post">the post</a></p>',
        { preserveAnchorText: true }
      )
    ).toBe('See the post');
    expect(
      htmlToText('<a href="https://example.com/post"></a>', {
        preserveAnchorText: true,
      })
    ).toBe('https://example.com/post');
  });

  it('drops script and style bodies along with their tags', () => {
    expect(
      htmlToText('<p>hi</p><script>alert(1)</script><style>p{color:red}</style>')
    ).toBe('hi');
  });

  it('keeps single WordPress line breaks and smiley alt text', () => {
    expect(
      htmlToText(
        '<p>one<br />\ntwo <img src="x.png" alt=":)" class="wp-smiley" /></p>\n<p>three <img src="a.png" alt="photo"></p>\n'
      )
    ).toBe('one\ntwo :)\n\nthree');
  });

  it('strips nested/split tag fragments to a fixpoint', () => {
    // A single-pass strip would turn "<scr<b>ipt>" into "<script>".
    expect(htmlToText('a<scr<b>ipt>alert(1)</scr</b>ipt>b')).not.toContain(
      '<script>'
    );
    expect(htmlToText('<<i>b</i>>x')).toBe('b>x');
  });

  it('decodes all named and numeric entities after stripping tags', () => {
    expect(htmlToText('caf&eacute; &mdash; &#8212; &#x2014;')).toBe(
      'café — — —'
    );
  });

  it('never double-decodes escaped markup', () => {
    expect(htmlToText('&amp;lt;b&amp;gt;')).toBe('&lt;b&gt;');
  });

  it('returns empty string for null/undefined', () => {
    expect(htmlToText(null)).toBe('');
    expect(htmlToText(undefined)).toBe('');
  });
});
