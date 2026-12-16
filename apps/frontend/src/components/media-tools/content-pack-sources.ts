/**
 * Premium BYOK content packs mint a licensed download URL from the item id at
 * import time (mint-then-ingest). Keep in sync with the backend registry
 * (`ProviderResolutionService.listManifests('contentpack')`).
 *
 * Shared by every frontend import path so a content-pack item never falls
 * through to the preview URL: Save to Files, the picker's `requireFile` mode,
 * the AI Designer, and the stock browser's direct save/post actions.
 */
export const CONTENT_PACK_SOURCES = new Set(['magnific', 'vecteezy', 'adobe-stock', 'envato']);

export const CONTENT_PACK_LABELS: Record<string, string> = {
  magnific: 'Magnific',
  vecteezy: 'Vecteezy',
  'adobe-stock': 'Adobe Stock',
  envato: 'Envato Elements',
};

export const isContentPackSource = (source?: string | null): boolean =>
  !!source && CONTENT_PACK_SOURCES.has(source);
