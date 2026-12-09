/**
 * "Blank" = the doc carries no real content, whatever its mode: image outputs
 * have no elements on page 1 (`children`) NOR on any extra page (`pages[]`),
 * video outputs have no clips on any track. A non-default background
 * (image/gradient/texture or a solid color other than white) counts as real
 * content, so a background-only design is not blank. This walks `pages[]` too
 * — a design whose only content sits on page 2+ is not blank.
 *
 * Used by the retention sweep (purge saved-but-blank canvases) and by preview
 * maintenance (a blank doc has nothing to render). A frontend twin lives at
 * `apps/frontend/src/components/media-tools/designer/designer-doc-blank.ts`
 * (autosave gate) — keep the semantics in lockstep.
 */

interface BlankCheckBackground {
  type?: 'color' | 'gradient' | 'image' | string;
  color?: string;
  texture?: unknown;
}

interface BlankCheckOutput {
  background?: string | BlankCheckBackground;
  bg?: BlankCheckBackground;
  children?: unknown[] | null;
  pages?: Array<{ background?: string | BlankCheckBackground; bg?: BlankCheckBackground; children?: unknown[] | null }> | null;
  tracks?: Array<{ clips?: unknown[] | null }> | null;
}

const DEFAULT_BACKGROUNDS = new Set(['#ffffff', '#fff', '#ffffffff', 'white', '']);

const isStructuredBackground = (value: unknown): value is BlankCheckBackground =>
  typeof value === 'object' && value !== null;

const hasRealBackground = (
  background?: string | BlankCheckBackground | null,
  bg?: BlankCheckBackground | null,
): boolean => {
  if (bg) {
    if (bg.type && bg.type !== 'color') return true;
    if (bg.texture) return true;
    if (bg.type === 'color' && bg.color && !DEFAULT_BACKGROUNDS.has(bg.color.toLowerCase())) {
      return true;
    }
  }
  if (typeof background === 'string' && background && !DEFAULT_BACKGROUNDS.has(background.toLowerCase())) {
    return true;
  }
  if (isStructuredBackground(background)) {
    if (background.type && background.type !== 'color') return true;
    if (background.texture) return true;
    if (background.type === 'color' && background.color && !DEFAULT_BACKGROUNDS.has(background.color.toLowerCase())) {
      return true;
    }
  }
  return false;
};

export const isBlankDoc = (
  doc: { outputs?: unknown } | null | undefined
): boolean => {
  const outputs = ((doc?.outputs ?? []) as BlankCheckOutput[]) ?? [];
  if (!Array.isArray(outputs) || !outputs.length) return true;
  return outputs.every((output) => {
    if (!output) return true;
    if (hasRealBackground(output.background, output.bg)) return false;
    if (Array.isArray(output.tracks)) {
      return (output.tracks ?? []).every(
        (track) => (track?.clips ?? []).length === 0
      );
    }
    if ((output?.children ?? []).length > 0) return false;
    return (output?.pages ?? []).every((page) => {
      if (hasRealBackground(page?.background, page?.bg)) return false;
      return (page?.children ?? []).length === 0;
    });
  });
};
