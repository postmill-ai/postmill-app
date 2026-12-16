/**
 * The `src` shapes a renderer can actually load.
 *
 * Shared by the document schema (`SrcSchema`) and the fileId→`src` resolver
 * (`composition-file-sources.ts`): a File row's stored path is only a usable
 * media source when it is one of these forms. Storage adapters without a public
 * URL persist a bare object key or a root-relative `/<key>` (MediaLocker
 * `stableRef`, legacy R2 `getFileUrl`), which the headless renderer cannot
 * fetch — resolving those into a clip would fail later, so the resolver must
 * treat them as unresolved instead.
 */
import { isSvgMarkupSrc } from './svg-src';

export const isRenderableSrc = (src: string): boolean =>
  src.startsWith('data:') ||
  /^https?:\/\//.test(src) ||
  // Same-origin relative upload path — the local storage adapter returns
  // exactly this shape when FRONTEND_URL is unset. Restricted to the
  // /uploads/ prefix (not any root-relative URL) so an attacker-controlled
  // doc can't point the renderer at an arbitrary same-origin route.
  /^\/uploads\//.test(src);

/** Full `SrcSchema` contract: a renderable URL, or raw SVG markup (icons). */
export const isDesignerSrc = (src: string): boolean =>
  isRenderableSrc(src) || isSvgMarkupSrc(src);
