const TIFF_EXTENSIONS = new Set(['tif', 'tiff']);

/**
 * True when a Designer source URL points at a TIFF file. Browsers other than
 * Safari cannot draw these directly, so the canvas resolves them through the
 * Designer proxy; the AI endpoints still receive raw storage URLs, so callers
 * must not send a TIFF there.
 */
export const isTiffImageSource = (src?: string | null): boolean => {
  if (!src) return false;
  const path = src.toLowerCase().split(/[?#]/, 1)[0];
  const name = path.split('/').pop() || '';
  const dot = name.lastIndexOf('.');
  return dot > 0 && TIFF_EXTENSIONS.has(name.slice(dot + 1));
};
