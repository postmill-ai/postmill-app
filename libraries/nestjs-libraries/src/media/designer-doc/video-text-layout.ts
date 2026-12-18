import { textForOrientation, textOrientationSource, type TextOrientation } from './text-orientation';

export type VideoTextAlign = 'left' | 'center' | 'right' | 'justify';

export interface VideoTextLine {
  text: string;
  width: number;
  lastInParagraph: boolean;
}

export interface CaptionLayoutWord {
  word: string;
  /** Multiplier applied to the clip font size when this word is the active one. */
  scale?: number;
  /** Font weight for this word; omitted uses the measure callback's default. */
  weight?: number;
  /** The renderers paint a padded background box behind this word. */
  background?: boolean;
}

export interface CaptionWordPlacement {
  word: string;
  x: number;
  y: number;
  width: number;
  fontSize: number;
  /** Leftmost painted ink, relative to the layout origin. Negative when the stroke or background box starts left of it. */
  paintedLeft: number;
  /** Rightmost painted ink, relative to the layout origin. */
  paintedRight: number;
  /** Topmost painted ink, relative to the layout origin. Negative when a scaled word rises above it. */
  paintedTop: number;
  /** Bottommost painted ink, relative to the layout origin. */
  paintedBottom: number;
}

export interface CaptionWordsLayoutOptions {
  /** Stroke width in px; the renderers scale it with the word, so it adds ink around the glyph. */
  strokeWidth?: number;
}

export interface CaptionWordsLayout {
  words: CaptionWordPlacement[];
  contentWidth: number;
  contentHeight: number;
  /** Leftmost painted ink across all words, relative to the layout origin. */
  paintedLeft: number;
  /** Rightmost painted ink across all words, relative to the layout origin. */
  paintedRight: number;
  /** Topmost painted ink across all words, relative to the layout origin. */
  paintedTop: number;
  /** Bottommost painted ink across all words, relative to the layout origin. */
  paintedBottom: number;
  /** Painted ink (glyph, background box or stroke) falls left or right of the caption box. */
  overflowX: boolean;
  /** Painted ink falls above or below the caption box. */
  overflowY: boolean;
}

export interface VideoTextDrawOptions {
  text: string;
  textOrientation?: TextOrientation;
  width: number;
  height: number;
  fontSize: number;
  fontFamily?: string;
  fontWeight?: number;
  fontStyle?: 'normal' | 'italic';
  fill?: unknown;
  textStroke?: { color: string; width: number };
  align?: VideoTextAlign;
}

/** Grapheme-ish units matching Konva's wrapper (emoji, flags and combining marks). */
export const videoTextCharacters = (text: string): string[] =>
  [...text].reduce((acc: string[], char: string, index: number, array: string[]) => {
    if (/\p{Emoji}/u.test(char)) {
      const nextChar = array[index + 1];
      if (nextChar && /\p{Emoji_Modifier}|\u200D/u.test(nextChar)) {
        acc.push(char + nextChar);
        array[index + 1] = '';
      } else {
        acc.push(char);
      }
    } else if (/\p{Regional_Indicator}{2}/u.test(char + (array[index + 1] || ''))) {
      acc.push(char + array[index + 1]);
    } else if (index > 0 && /\p{Mn}|\p{Me}|\p{Mc}/u.test(char)) {
      acc[acc.length - 1] += char;
    } else if (char) {
      acc.push(char);
    }
    return acc;
  }, []);

/**
 * Konva-authoritative video-text layout: word wrapping with long-token splitting,
 * explicit paragraphs, and fixed-box overflow. A clip has no letter spacing or
 * padding, so its line height is exactly one fontSize (Konva's default).
 */
export const layoutVideoText = (
  text: string,
  maxWidth: number,
  maxHeight: number,
  fontSize: number,
  measure: (text: string) => number,
  align: VideoTextAlign = 'left'
): VideoTextLine[] => {
  const lines: VideoTextLine[] = [];
  const paragraphs = text.split('\n');
  const lineHeightPx = fontSize;
  let currentHeightPx = 0;
  const addLine = (value: string) => {
    const line = align === 'justify' ? value.trim() : value;
    lines.push({ text: line, width: measure(line), lastInParagraph: false });
  };

  for (let i = 0; i < paragraphs.length; i++) {
    let line = paragraphs[i];
    if (measure(line) > maxWidth) {
      while (line.length > 0) {
        const chars = videoTextCharacters(line);
        let low = 0;
        let high = chars.length;
        let match = '';
        let matchWidth = 0;
        while (low < high) {
          const mid = (low + high) >>> 1;
          const substr = chars.slice(0, mid + 1).join('');
          const substrWidth = measure(substr);
          if (substrWidth <= maxWidth) {
            low = mid + 1;
            match = substr;
            matchWidth = substrWidth;
          } else {
            high = mid;
          }
        }
        if (!match) break;

        const matchChars = videoTextCharacters(match);
        const nextChar = chars[matchChars.length];
        let wrapIndex: number;
        if ((nextChar === ' ' || nextChar === '-') && matchWidth <= maxWidth) {
          wrapIndex = matchChars.length;
        } else {
          wrapIndex = Math.max(matchChars.lastIndexOf(' '), matchChars.lastIndexOf('-')) + 1;
        }
        if (wrapIndex > 0) {
          low = wrapIndex;
          match = chars.slice(0, low).join('');
          matchWidth = measure(match);
        }

        addLine(match.trimRight());
        currentHeightPx += lineHeightPx;
        if (currentHeightPx + lineHeightPx > maxHeight) break;
        line = chars.slice(low).join('').trimLeft();
        if (line.length > 0 && measure(line) <= maxWidth) {
          addLine(line);
          currentHeightPx += lineHeightPx;
          break;
        }
      }
    } else {
      addLine(line);
      currentHeightPx += lineHeightPx;
    }
    if (lines.length) lines[lines.length - 1].lastInParagraph = true;
    if (currentHeightPx + lineHeightPx > maxHeight) break;
  }
  return lines;
};

/**
 * Word-level caption layout, matching the preview and frame renderer.
 *
 * Captions are laid out by word, not by token: a word is never split, and it
 * only wraps once the line already holds something (`x > 0`). An oversized
 * first word therefore stays on its line and sticks out of the authored box
 * instead of being folded into extra lines the way `layoutVideoText` would.
 * Line height is 1.35 × fontSize, and a word's own scale/weight is supplied by
 * the caller so karaoke and word-pop styling measure the way they paint.
 *
 * Both renderers grow a scaled word from its baseline: its top is
 * `y + fontSize - scaled`, so word-pop paints above the line. The painted
 * extent also includes each word's background box and the stroke ink, on all
 * four sides, so overflow is measured from what is actually drawn rather than
 * the line box.
 */
export const layoutCaptionWords = (
  words: CaptionLayoutWord[],
  maxWidth: number,
  maxHeight: number,
  fontSize: number,
  measure: (text: string, fontSize: number, weight?: number) => number,
  options: CaptionWordsLayoutOptions = {}
): CaptionWordsLayout => {
  const lineHeight = fontSize * 1.35;
  const spaceWidth = measure(' ', fontSize);
  const strokeWidth = options.strokeWidth ?? 0;
  const placements: CaptionWordPlacement[] = [];
  let x = 0;
  let y = 0;
  let contentWidth = 0;
  let contentHeight = 0;
  let paintedLeft = 0;
  let paintedRight = 0;
  let paintedTop = 0;
  let paintedBottom = 0;
  let overflowX = false;
  let overflowY = false;

  for (const item of words) {
    const scale = item.scale ?? 1;
    const scaledSize = fontSize * scale;
    const width = measure(item.word, scaledSize, item.weight);
    if (x + width > maxWidth && x > 0) {
      x = 0;
      y += lineHeight;
    }
    // The glyph sits on the line's baseline; a scaled word grows upward, while
    // the background rect (fillRect(x - 2, y - 2, width + 4, scaled + 4)) and
    // the stroke (lineWidth = strokeWidth × scale, centred on the glyph) add
    // ink beyond it.
    const strokePad = (strokeWidth * scale) / 2;
    const inkPad = Math.max(strokePad, item.background ? 2 : 0);
    const inkLeft = x - inkPad;
    const inkRight = x + width + inkPad;
    const inkTop = Math.min(y + fontSize - scaledSize - strokePad, item.background ? y - 2 : Infinity);
    const inkBottom = Math.max(y + fontSize + strokePad, item.background ? y + scaledSize + 2 : -Infinity);
    placements.push({
      word: item.word, x, y, width, fontSize: scaledSize,
      paintedLeft: inkLeft, paintedRight: inkRight, paintedTop: inkTop, paintedBottom: inkBottom,
    });
    contentWidth = Math.max(contentWidth, x + width);
    contentHeight = Math.max(contentHeight, y + fontSize);
    paintedLeft = Math.min(paintedLeft, inkLeft);
    paintedRight = Math.max(paintedRight, inkRight);
    paintedTop = Math.min(paintedTop, inkTop);
    paintedBottom = Math.max(paintedBottom, inkBottom);
    if (inkLeft < -0.5 || inkRight > maxWidth + 0.5) overflowX = true;
    if (inkTop < -0.5 || inkBottom > maxHeight + 0.5) overflowY = true;
    x += width + spaceWidth;
  }

  return {
    words: placements, contentWidth, contentHeight,
    paintedLeft, paintedRight, paintedTop, paintedBottom, overflowX, overflowY,
  };
};

/** Draw a layout exactly as Konva Text does: centred baseline and per-character justification. */
export const drawVideoText = (
  ctx: {
    font: string;
    fillStyle: unknown;
    strokeStyle?: unknown;
    lineWidth?: number;
    miterLimit?: number;
    textBaseline: string;
    textAlign: string;
    measureText: (text: string) => { width: number };
    fillText: (text: string, x: number, y: number) => void;
    strokeText?: (text: string, x: number, y: number) => void;
  },
  options: VideoTextDrawOptions
): VideoTextLine[] => {
  const text = textForOrientation(options.text, options.textOrientation);
  if (!text) return [];
  const fontSize = options.fontSize;
  const align = options.align || 'left';
  ctx.font = `${options.fontStyle === 'italic' ? 'italic ' : ''}${options.fontWeight || 400} ${fontSize}px "${options.fontFamily || 'Arial'}"`;
  ctx.fillStyle = options.fill || '#000000';
  ctx.strokeStyle = options.textStroke?.color || '#000000';
  ctx.lineWidth = options.textStroke?.width || 0;
  ctx.miterLimit = 2;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  const measure = (text: string) => ctx.measureText(text).width;
  const paint = (text: string, x: number, y: number) => {
    if (options.textStroke && options.textStroke.width > 0) ctx.strokeText?.(text, x, y);
    ctx.fillText(text, x, y);
  };
  const lines = layoutVideoText(
    text,
    options.width,
    options.height,
    fontSize,
    measure,
    align
  );

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const y = index * fontSize + fontSize / 2;
    let x = align === 'right'
      ? options.width - line.width
      : align === 'center'
        ? (options.width - line.width) / 2
        : 0;
    if (align === 'justify' && !line.lastInParagraph) {
      const spaces = line.text.split(' ').length - 1;
      for (const char of videoTextCharacters(line.text)) {
        if (char === ' ') x += (options.width - line.width) / spaces;
        paint(char, x, y);
        x += measure(char);
      }
    } else {
      paint(line.text, x, y);
    }
  }
  return lines;
};

export const videoTextLayoutSource = (): string =>
  `${textOrientationSource()}\n` +
  `const videoTextCharacters = ${String(videoTextCharacters)};\n` +
  `const layoutVideoText = ${String(layoutVideoText)};\n` +
  `const drawVideoText = ${String(drawVideoText)};`;
