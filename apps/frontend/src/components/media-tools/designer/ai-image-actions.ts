'use client';

import { detectFocalPoint } from './reflow';
import { probeImageNaturalSize } from './elements';
import type { DesignerElement } from './designer.store';
import i18next from '@postmill-ai/react/translation/i18next';
import { pageChildren } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.pages';
import {
  backgroundRemovalPatch,
  flattenedBackgroundRemovalPatch,
  type BackgroundRemovalAsset,
  type BackgroundRemovalFit,
} from './background-removal';
import {
  discardBackgroundRemovalMask,
  uploadBackgroundRemovalMask,
} from './background-removal-mask';
import { stickerPatch, type StickerSettings } from './sticker-preset';
import { readErrorMessage as readSharedErrorMessage } from './read-error-message';
import { discardBackgroundRemovalAsset } from './background-removal-asset';

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
type StoreApi = ReturnType<typeof import('./designer.store').createDesignerStore>;

export { aiOutpaint, OUTPAINT_MODES } from './outpaint';

interface AiActionArgs {
  fetch: FetchLike;
  store: StoreApi;
  elementId: string;
  storeArtifact?: boolean;
  probe?: (src: string) => Promise<{ width: number; height: number } | null>;
}

const getElement = (store: StoreApi, elementId: string): DesignerElement | undefined => {
  const st = store.getState();
  const out = st.doc.outputs[st.currentOutput] as any;
  return pageChildren(out, st.currentPage)?.find((c: any) => c.id === elementId);
};

const getSrc = (store: StoreApi, elementId: string): string | undefined =>
  getElement(store, elementId)?.src;

// Shared by the inspector AI Tools and the Tools menu so the implementation
// lives in exactly one place (D-10).

// Nest's ThrottlerGuard body. The shared response handler already shows the
// user-facing rate-limit notice; echoing this framework string replaces that
// notice with untranslated internals.
const THROTTLER_REASON = /^(?:ThrottlerException:\s*)?Too Many Requests$/i;

// Failure envelopes carry the reason under `message` (502 provider-upstream)
// or `error` (409 capability) — surface it in the toast instead of a bare "Failed".
// Delegate envelope parsing to the shared reader, but normalise a throttled
// response here as well so the Designer's local callers never replace the
// localized 429 notice with Nest's framework text.
export const readErrorMessage = async (res: Response, fallback: string): Promise<string> => {
  const reason = await readSharedErrorMessage(res, fallback);
  if (res.status === 429 && THROTTLER_REASON.test(reason)) {
    return i18next.t(
      'rate_limited',
      'Too many requests. Please slow down and try again in a moment.'
    );
  }
  return reason;
};

export interface StaticBackgroundRemovalCandidate {
  before: DesignerElement;
  source: BackgroundRemovalAsset;
  asset: BackgroundRemovalAsset;
  history: unknown;
}

export const staticMediaMatches = (before: DesignerElement, current?: DesignerElement) => !!current &&
  current.src === before.src &&
  current.originalSrc === before.originalSrc &&
  current.originalFileId === before.originalFileId &&
  JSON.stringify(current.smartFilters || []) === JSON.stringify(before.smartFilters || []);

export const aiRemoveBackground = async ({
  fetch,
  store,
  elementId,
  storeArtifact,
  probe = probeImageNaturalSize,
}: AiActionArgs): Promise<StaticBackgroundRemovalCandidate | null> => {
  const before = getElement(store, elementId);
  if (!before?.src) throw new Error('No image');
  const history = store.getState().history;
  const res = await fetch('/media/remove-background', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      imageUrl: before.src,
      ...(storeArtifact === false ? { storeArtifact: false } : {}),
    }),
  });
  if (!res.ok) throw new Error(await readErrorMessage(res, 'Background removal failed'));
  const data = await res.json() as { url?: string; fileId?: string };
  if (!data.url) throw new Error('Background removal failed');
  const sourceSize = before.naturalWidth && before.naturalHeight
    ? { width: before.naturalWidth, height: before.naturalHeight }
    : null;
  const [natural, originalNatural] = await Promise.all([
    probe(data.url),
    sourceSize ? Promise.resolve(sourceSize) : probe(before.src),
  ]);
  const candidate = {
    before,
    history,
    source: {
      url: before.src,
      fileId: before.fileId,
      naturalWidth: originalNatural?.width,
      naturalHeight: originalNatural?.height,
    },
    asset: {
      url: data.url,
      fileId: data.fileId,
      naturalWidth: natural?.width,
      naturalHeight: natural?.height,
    },
  };
  const current = store.getState().history === history && staticMediaMatches(before, getElement(store, elementId));
  if (!current) await discardBackgroundRemovalAsset(fetch, candidate.asset.fileId);
  return current ? candidate : null;
};

export const applyAiRemoveBackground = async ({
  store,
  candidate,
  output,
  fit = 'manual',
  fetch,
  createMask = uploadBackgroundRemovalMask,
  sticker,
  preserveAsset = false,
}: {
  store: StoreApi;
  candidate: StaticBackgroundRemovalCandidate;
  output: { width: number; height: number };
  fit?: BackgroundRemovalFit;
  fetch: FetchLike;
  createMask?: typeof uploadBackgroundRemovalMask;
  sticker?: StickerSettings;
  preserveAsset?: boolean;
}): Promise<boolean> => {
  if (store.getState().history !== candidate.history ||
    !staticMediaMatches(candidate.before, getElement(store, candidate.before.id))) {
    if (!preserveAsset) await discardBackgroundRemovalAsset(fetch, candidate.asset.fileId);
    return false;
  }
  const reviewedPatch = backgroundRemovalPatch({
    source: candidate.source,
    mask: candidate.asset,
    output,
    fit,
  });
  let mask: Awaited<ReturnType<typeof uploadBackgroundRemovalMask>> | null = null;
  try {
    mask = await createMask({
      fetch,
      source: candidate.source,
      cutout: candidate.asset,
      frame: {
        width: reviewedPatch.width ?? candidate.before.width,
        height: reviewedPatch.height ?? candidate.before.height,
        crop: 'crop' in reviewedPatch ? reviewedPatch.crop : candidate.before.crop,
        fitMode: reviewedPatch.fitMode ?? candidate.before.fitMode,
        focalPoint: 'focalPoint' in reviewedPatch ? reviewedPatch.focalPoint : candidate.before.focalPoint,
      },
      id: candidate.before.id,
    });
  } catch {
    // A mask that cannot be read or saved must not discard the provider result.
  }
  if (store.getState().history !== candidate.history ||
    !staticMediaMatches(candidate.before, getElement(store, candidate.before.id))) {
    if (mask) await discardBackgroundRemovalMask(fetch, mask);
    if (!preserveAsset) await discardBackgroundRemovalAsset(fetch, candidate.asset.fileId);
    return false;
  }
  const removalPatch = mask
    ? { ...reviewedPatch, maskSrc: mask.src, maskFileId: mask.fileId, maskEnabled: true }
    : flattenedBackgroundRemovalPatch({ asset: candidate.asset, output, fit });
  store.getState().updateElement(candidate.before.id, sticker
    ? { ...removalPatch, ...stickerPatch(sticker, getElement(store, candidate.before.id)?.styles) }
    : removalPatch);
  store.getState().pushHistory(sticker ? 'turn_into_sticker' : 'remove_background');
  if (mask && !preserveAsset) await discardBackgroundRemovalAsset(fetch, candidate.asset.fileId);
  return true;
};

const directSequences = new WeakMap<StoreApi, Map<string, number>>();

const runDirectImageEdit = async ({
  args,
  path,
  body,
  fallback,
  label,
  patch,
}: {
  args: AiActionArgs;
  path: string;
  body: Record<string, unknown>;
  fallback: string;
  label: string;
  patch: (url: string, fileId?: string) => Partial<DesignerElement>;
}): Promise<boolean> => {
  const { fetch, store, elementId } = args;
  const before = getElement(store, elementId);
  if (!before?.src) throw new Error('No image');
  const history = store.getState().history;
  let sequences = directSequences.get(store);
  if (!sequences) {
    sequences = new Map();
    directSequences.set(store, sequences);
  }
  const sequence = (sequences.get(elementId) || 0) + 1;
  sequences.set(elementId, sequence);

  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ imageUrl: before.src, ...body }),
  });
  if (!res.ok) throw new Error(await readErrorMessage(res, fallback));
  const data = await res.json() as { url?: string; fileId?: string };
  if (!data.url) throw new Error(fallback);
  if (sequences.get(elementId) !== sequence || store.getState().history !== history ||
    !staticMediaMatches(before, getElement(store, elementId))) {
    await discardBackgroundRemovalAsset(fetch, data.fileId);
    return false;
  }

  if (!store.getState().updateElement(elementId, patch(data.url, data.fileId))) {
    await discardBackgroundRemovalAsset(fetch, data.fileId);
    return false;
  }
  store.getState().pushHistory(label);
  return true;
};

export const aiUpscale = async (args: AiActionArgs, scale: number): Promise<boolean> =>
  runDirectImageEdit({
    args,
    path: '/media/upscale',
    body: { scale },
    fallback: 'Upscale failed',
    label: 'Upscale image',
    patch: (url, fileId) => ({
      src: url,
      fileId,
      maskSrc: undefined,
      maskFileId: undefined,
      maskEnabled: undefined,
    }),
  });

export const aiInpaint = async (
  args: AiActionArgs,
  { maskUrl, prompt }: { maskUrl: string; prompt: string }
): Promise<boolean> =>
  runDirectImageEdit({
    args,
    path: '/media/inpaint',
    body: { maskUrl, prompt },
    fallback: 'Inpaint failed',
    label: 'Inpaint image',
    patch: (url, fileId) => ({ src: url, fileId }),
  });

export const aiImageToImage = async (args: AiActionArgs, prompt: string): Promise<boolean> =>
  runDirectImageEdit({
    args,
    path: '/media/image-to-image',
    body: { prompt },
    fallback: 'Image-to-image failed',
    label: 'Image to image',
    patch: (url, fileId) => ({ src: url, fileId }),
  });

export const aiDetectSubject = async ({ fetch, store, elementId }: AiActionArgs): Promise<void> => {
  const src = getSrc(store, elementId);
  if (!src) throw new Error('No image');
  const fp = await detectFocalPoint(src, fetch);
  store.getState().updateElement(elementId, { focalPoint: fp });
};
