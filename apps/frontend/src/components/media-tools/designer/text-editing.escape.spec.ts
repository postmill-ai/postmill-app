import { describe, it, expect } from 'vitest';
import { runsToHtml } from './text-editing';
import type { DesignerElement, TextRun } from './designer.store';

const el = {
  id: 't1',
  type: 'text',
  x: 0,
  y: 0,
  width: 200,
  height: 50,
  fill: '#000000',
  fontFamily: 'Arial',
  fontSize: 16,
  fontWeight: 400,
} as unknown as DesignerElement;

describe('runsToHtml escaping', () => {
  it('escapes HTML in run text fed to dangerouslySetInnerHTML', () => {
    const html = runsToHtml(
      [{ text: '<img src=x onerror=alert(1)>' } as unknown as TextRun],
      el
    );
    expect(html).toContain('&lt;img');
    expect(html).not.toContain('<img');
  });

  it('still converts newlines to <br> after escaping', () => {
    const html = runsToHtml([{ text: 'a\nb' } as unknown as TextRun], el);
    expect(html).toContain('a<br>b');
  });

  it('drops a crafted run fill instead of injecting markup into the style attribute', () => {
    const html = runsToHtml(
      [
        {
          text: 'run',
          fill: 'red"><img src=x onerror=alert(1)>',
        } as unknown as TextRun,
      ],
      el
    );
    expect(html).not.toContain('<img');
    expect(html).not.toContain('onerror');
    expect(html).not.toContain('&quot;');
    expect(html).toBe('run');
  });

  it('drops a crafted run font family instead of injecting an event handler', () => {
    const html = runsToHtml(
      [
        {
          text: 'run',
          fontFamily: 'Arial" onmouseover="alert(1)',
        } as unknown as TextRun,
      ],
      el
    );
    expect(html).not.toContain('onmouseover');
    expect(html).not.toContain('&quot;');
    expect(html).toBe('run');
  });

  it('drops a font family that tries to add a CSS declaration', () => {
    const html = runsToHtml(
      [
        {
          text: 'run',
          fontFamily: 'Arial; background-image:url(https://example.test/x)',
        } as unknown as TextRun,
      ],
      el
    );
    expect(html).toBe('run');
  });

  it('escapes every surviving style value as a second line of defence', () => {
    const html = runsToHtml(
      [{ text: 'run', fill: 'red' } as unknown as TextRun],
      el
    );
    expect(html).toContain('style="color:red"');
  });

  it('keeps non-ASCII and punctuated custom font families', () => {
    const html = runsToHtml(
      [
        { text: 'a', fontFamily: '思源黑体' } as unknown as TextRun,
        { text: 'b', fontFamily: 'Noto Sans 日本語' } as unknown as TextRun,
        { text: 'c', fontFamily: 'Brand (Display)' } as unknown as TextRun,
      ],
      el
    );
    expect(html).toContain('思源黑体');
    expect(html).toContain('Noto Sans 日本語');
    expect(html).toContain('Brand (Display)');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('onerror');
  });

  it('keeps valid functional, named, and catalog font values', () => {
    const html = runsToHtml(
      [
        {
          text: 'a',
          fill: 'rgba(10, 20, 30, 0.5)',
          fontFamily: 'Helvetica Neue',
        } as unknown as TextRun,
        {
          text: 'b',
          fill: '#ff0000',
          fontFamily: 'Playfair Display',
        } as unknown as TextRun,
        {
          text: 'c',
          fill: 'currentColor',
          fontFamily: 'system-ui',
        } as unknown as TextRun,
      ],
      el
    );
    expect(html).toContain('color:rgba(10, 20, 30, 0.5)');
    expect(html).toContain('font-family:Helvetica Neue');
    expect(html).toContain('color:#ff0000');
    expect(html).toContain('font-family:Playfair Display');
    expect(html).toContain('color:currentColor');
    expect(html).toContain('font-family:system-ui');
  });
});

describe('runsToHtml trailing empty lines', () => {
  it('renders a trailing newline as an empty block, not a bare <br>', () => {
    expect(runsToHtml([{ text: 'abcd\n' } as TextRun], el)).toBe('abcd<div><br></div>');
  });

  it('keeps the run styling on the text before the empty line', () => {
    expect(runsToHtml([{ text: 'abcd\n', fontWeight: 700 } as TextRun], el)).toBe(
      '<span style="font-weight:700">abcd</span><div><br></div>'
    );
  });

  it('renders newline-only text as the empty lines it round-trips to', () => {
    // One newline is two empty lines; two newlines are three.
    expect(runsToHtml([{ text: '\n' } as TextRun], el)).toBe(
      '<div><br></div><div><br></div>'
    );
    expect(runsToHtml([{ text: '\n\n' } as TextRun], el)).toBe(
      '<div><br></div><div><br></div><div><br></div>'
    );
  });

  it('adds one empty block for a trailing newline after earlier runs', () => {
    expect(
      runsToHtml([{ text: 'ab', fontWeight: 700 }, { text: '\n' } as TextRun], el)
    ).toBe('<span style="font-weight:700">ab</span><div><br></div>');
  });

  it('counts trailing newlines across runs when a style splits the tail', () => {
    // The Text panel writes this shape for a selection that starts at the end
    // of the line and ends inside the first blank line.
    expect(
      runsToHtml(
        [
          { text: 'abcd' },
          { text: '\n', fontWeight: 700 },
          { text: '\n' },
        ] as TextRun[],
        el
      )
    ).toBe('abcd<span style="font-weight:700"></span><div><br></div><div><br></div>');
  });

  it('renders newline-only text split across runs as all its empty lines', () => {
    expect(runsToHtml([{ text: '\n' }, { text: '\n' }] as TextRun[], el)).toBe(
      '<div><br></div><div><br></div><div><br></div>'
    );
  });

  it('keeps an internal newline as a <br> when a later run ends the text', () => {
    expect(
      runsToHtml([{ text: 'a\nb' }, { text: '\n', fontWeight: 700 }] as TextRun[], el)
    ).toBe('a<br>b<span style="font-weight:700"></span><div><br></div>');
  });
});
