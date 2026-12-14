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
