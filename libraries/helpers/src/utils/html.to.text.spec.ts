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
    expect(htmlToText('a<scr<b>ipt>alert(1)</scr</b>ipt>b')).toBe('ab');
    expect(htmlToText('<<i>b</i>>x')).toBe('x');
  });

  it('removes nested and split script tags completely', () => {
    expect(
      htmlToText('<script>one<script>two</script>three</script><p>ok</p>')
    ).toBe('ok');
    expect(
      htmlToText('a<scr<script></script>ipt>alert(1)</script>b')
    ).toBe('ab');
  });

  it('removes uppercase script tags and script tags with attributes', () => {
    expect(
      htmlToText('before<SCRIPT type="text/javascript">alert(1)</SCRIPT>after')
    ).toBe('beforeafter');
    expect(htmlToText('<Style media="all">p{color:red}</Style>ok')).toBe('ok');
  });

  it('does not leave tag-like sequences for unterminated script tags', () => {
    const result = htmlToText('<p>ok</p><script>alert(1)');
    expect(result).toBe('ok\nalert(1)');
    expect(result).not.toContain('<');
    expect(htmlToText('safe<script')).toBe('safescript');
  });

  it('keeps normal text, emoji image alt text, and line breaks unchanged', () => {
    expect(htmlToText('plain text')).toBe('plain text');
    expect(
      htmlToText('hi <img src="x.png" alt=":)" class="emoji"> there')
    ).toBe('hi :) there');
    expect(htmlToText('one<br>two<br />three')).toBe('one\ntwo\nthree');
  });

  it('drops tag openers that only appear after entity decoding', () => {
    expect(htmlToText('&lt;script&gt;alert(1)&lt;/script&gt;')).not.toContain(
      '<'
    );
    expect(htmlToText('&lt;script&gt;alert(1)&lt;/script&gt;')).toBe('');
    expect(htmlToText('safe &lt;script')).toBe('safe script');
    expect(htmlToText('&lt;style&gt;p{}&lt;/style&gt;ok')).toBe('ok');
    expect(htmlToText('&lt;img src=x onerror=alert(1)&gt;ok')).toBe('ok');
    expect(htmlToText('&lt;input disabled checked&gt;ok')).toBe('ok');
    expect(htmlToText('&lt;img alt="a &gt; b" src=x&gt;ok')).toBe('ok');
    expect(htmlToText('&lt;b&gt;bold&lt;/b&gt;')).toBe('bold');
  });

  it('preserves legitimate less-than text decoded from entities', () => {
    expect(htmlToText('I &lt;3 this')).toBe('I <3 this');
    expect(htmlToText('Use &lt;T&gt; for generics')).toBe(
      'Use <T> for generics'
    );
    expect(htmlToText('1 &lt; 2 &amp;&amp; 3 &gt; 2')).toBe(
      '1 < 2 && 3 > 2'
    );
    expect(htmlToText('List&lt;string&gt; and Map&lt;K, V&gt;')).toBe(
      'List<string> and Map<K, V>'
    );
    expect(htmlToText('Array&lt;Map&lt;K, V&gt;&gt;')).toBe(
      'Array<Map<K, V>>'
    );
  });

  it('preserves decoded comparisons that collide with HTML tag names', () => {
    expect(htmlToText('if a &lt; b &amp;&amp; c &gt; d')).toBe(
      'if a < b && c > d'
    );
    expect(htmlToText('if a &lt;b and c&gt; d')).toBe('if a <b and c> d');
    expect(htmlToText('if a &lt;code, b&gt; c')).toBe('if a <code, b> c');
  });

  it('preserves decoded generics whose type names are HTML tag names', () => {
    expect(htmlToText('Array&lt;object&gt; and Map&lt;data&gt;')).toBe(
      'Array<object> and Map<data>'
    );
    expect(
      htmlToText('Array&lt;b&gt; Foo&lt;code&gt; Bar&lt;var&gt; Baz&lt;map&gt;')
    ).toBe('Array<b> Foo<code> Bar<var> Baz<map>');
    expect(htmlToText('Map&lt;data, string&gt;')).toBe('Map<data, string>');
    expect(htmlToText('Array&lt;b, code&gt;')).toBe('Array<b, code>');
  });

  it('neutralizes deeply nested split entity-encoded markup', () => {
    for (const depth of [20, 40]) {
      const nested =
        '&lt;scr' +
        '&lt;b'.repeat(depth) +
        '&gt;'.repeat(depth) +
        'ipt&gt;';
      const result = htmlToText(nested);
      expect(result).not.toContain('<');
      expect(result).not.toMatch(/script/i);
    }
  });

  it('preserves decoded comparisons containing multiple less-than signs', () => {
    expect(htmlToText('if a &lt;b and c &lt;d')).toBe('if a <b and c <d');
    expect(htmlToText('x &lt;y and z &lt;w')).toBe('x <y and z <w');
  });

  it('neutralizes an unbalanced dangerous split tag without truncating text', () => {
    const result = htmlToText('&lt;scr&lt;b&gt;ipt&gt;');
    expect(result).not.toContain('<');
    expect(result).not.toMatch(/script/i);
  });

  it('preserves raw plain-text less-than characters that are not markup', () => {
    expect(htmlToText('I <3 this')).toBe('I <3 this');
    expect(htmlToText('1 < 2')).toBe('1 < 2');
  });

  it('handles repeated decoded unbalanced tag fragments in linear time', () => {
    const start = performance.now();
    for (const fragment of ['&lt;!', '&lt;?', '&lt;/']) {
      const input = fragment.repeat(20_000);
      expect(htmlToText(input)).toBe(decodeHtmlEntities(input));
    }
    const hyphenated = '&lt;a-'.repeat(20_000);
    expect(htmlToText(hyphenated)).toBe('a-'.repeat(20_000));
    expect(performance.now() - start).toBeLessThan(5000);
  });

  it('handles 100 KB of adversarial markup without quadratic blow-up', () => {
    const inputs = [
      '<'.repeat(100_000),
      '<script'.repeat(14_000),
      '<script>'.repeat(11_000),
      '<a>'.repeat(25_000),
      '&lt;a"'.repeat(14_000),
      '&lt;img alt="'.repeat(7_000),
    ];
    const start = performance.now();
    for (const input of inputs) {
      expect(htmlToText(input)).not.toContain('<');
    }
    expect(performance.now() - start).toBeLessThan(5000);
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
