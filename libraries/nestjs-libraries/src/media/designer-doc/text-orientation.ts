import type { DesignerElement, TextRun } from './designer-doc.schema';

export type TextOrientation = 'horizontal' | 'vertical';

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export const verticalText = (text: string): string =>
  text
    .split('\n')
    .map((paragraph) =>
      Array.from(graphemeSegmenter.segment(paragraph), ({ segment }) => segment).join('\n')
    )
    .join('\n\n');

export const textForOrientation = (
  text: string,
  orientation: TextOrientation | undefined
): string => (orientation === 'vertical' ? verticalText(text) : text);

type OrientedText = Pick<
  DesignerElement,
  'text' | 'richText' | 'textOrientation' | 'curve' | 'textPath'
>;

export const projectTextOrientation = <T extends OrientedText>(element: T): T => {
  if (element.textOrientation !== 'vertical' || element.textPath || element.curve) {
    return element;
  }
  const sourceText = element.text ?? element.richText?.map((run) => run.text).join('') ?? '';
  const richText = element.richText?.map((run, index, runs): TextRun => ({
    ...run,
    text: verticalText(run.text) + (index < runs.length - 1 ? '\n' : ''),
  }));
  return {
    ...element,
    text: verticalText(sourceText),
    ...(richText ? { richText } : {}),
  };
};

export const textOrientationSource = (): string =>
  `const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });\n` +
  `const verticalText = ${String(verticalText)};\n` +
  `const textForOrientation = ${String(textForOrientation)};`;
