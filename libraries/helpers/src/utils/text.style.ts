export const CUSTOM_TEXT_STYLES = ['script', 'small-caps'] as const;

export const sanitizeTextStyleAttributes = (value: string): string =>
  value.replace(
    /\sdata-text-style\s*=\s*(["'])(.*?)\1/gi,
    (attribute, quote: string, style: string) =>
      CUSTOM_TEXT_STYLES.includes(style as (typeof CUSTOM_TEXT_STYLES)[number])
        ? ` data-text-style=${quote}${style}${quote}`
        : '',
  );
