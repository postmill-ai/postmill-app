import { describe, it, expect } from 'vitest';
import { stripHtmlValidation } from './strip.html.validation';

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

  it('does not change hard-break handling in other editor modes', () => {
    const input = '<p>see<br>sale</p>';
    expect(stripHtmlValidation('markdown', input).trim()).toBe('seesale');
    expect(stripHtmlValidation('html', input)).toBe('<p>seesale</p>');
    expect(stripHtmlValidation('normal', input, true, false, true)).toBe(input);
  });
});
