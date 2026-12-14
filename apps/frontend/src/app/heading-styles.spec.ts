import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const globalStyles = readFileSync(resolve(__dirname, 'global.scss'), 'utf8');
const colors = readFileSync(resolve(__dirname, 'colors.scss'), 'utf8');

const darkColors = colors.match(/\.dark\s*\{([\s\S]*?)\}/)?.[1] ?? '';
const color = (name: string) => {
  const value = darkColors.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6});`))?.[1];
  if (!value) throw new Error(`Missing dark-mode hex color: ${name}`);
  return value;
};

const luminance = (hex: string) => {
  const channels = [1, 3, 5].map((offset) => parseInt(hex.slice(offset, offset + 2), 16) / 255);
  const linear = channels.map((value) =>
    value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  );
  return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
};

const contrast = (foreground: string, background: string) => {
  const [lighter, darker] = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (lighter + 0.05) / (darker + 0.05);
};

describe('heading styles', () => {
  it('does not override font family or color on bare h1-h3 elements', () => {
    const rules = [...globalStyles.matchAll(/^\s*h[1-3]\s*\{([^}]*)\}/gm)]
      .map((match) => match[1])
      .filter((body) => /(?:font-family|(?<![-\w])color)\s*:/.test(body));

    expect(rules).toEqual([]);
  });

  it('does not register Wendy One for application headings and keeps the shared eyebrow class', () => {
    expect(globalStyles).not.toMatch(/font-family:\s*['"]Wendy One['"]/);
    expect(globalStyles).not.toMatch(/\.font-wendy\b/);
    expect(globalStyles).toMatch(/\.eyebrow-label\s*\{/);
  });

  it.each(['heading-h1', 'heading-accent', 'new-btn-text'])(
    'keeps dark-mode --%s at AAA contrast on page and card backgrounds',
    (token) => {
      for (const background of ['new-bgColor', 'new-bgColorInner']) {
        expect(contrast(color(token), color(background))).toBeGreaterThanOrEqual(7);
      }
    }
  );

  it('keeps dark-mode helper text at AA contrast on page and card backgrounds', () => {
    for (const background of ['new-bgColor', 'new-bgColorInner']) {
      expect(contrast(color('new-table-text'), color(background))).toBeGreaterThanOrEqual(4.5);
    }
  });
});
