'use client';

import { genId } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.migrate';
import { pageChildren, withPageChildren } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.pages';
import { DESIGNER_DOC_VERSION } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.limits';
import { IMAGE_SOURCE_MAX_BYTES } from '@postmill-ai/nestjs-libraries/media/image-source.limits';
import type { DesignerElement, DesignerOutput } from './designer.store';
import { aiRemoveBackground, readErrorMessage, staticMediaMatches } from './ai-image-actions';
import { loadMaskImage, uploadBackgroundRemovalMask, type BackgroundRemovalMaskFrame } from './background-removal-mask';
import { originalSubjectWithAlpha, rasterizeMediaFrame } from './image-edit-pixels';
import { commitCanvas, type CommitResult } from './raster-layers';

export const PRODUCT_SCENE_STYLES = ['minimalist', 'luxury', 'promotional', 'lifestyle'] as const;
export const MAX_PRODUCT_SCENE_FORMATS_PER_RUN = 4;
export type ProductSceneStyle = typeof PRODUCT_SCENE_STYLES[number];

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
type Store = ReturnType<typeof import('./designer.store').createDesignerStore>;

export interface ProductSceneRequest {
  style: ProductSceneStyle;
  prompt?: string;
  targetOutputIds?: string[];
}

export interface ProductSceneFormat {
  id: string;
  name: string;
  width: number;
  height: number;
}

export interface ProductSceneVariation {
  id: string;
  backgroundUrl: string;
  fileId?: string;
  previewUrl: string;
}

export interface ProductSceneTarget {
  before: DesignerElement;
  outputId: string;
  outputIndex: number;
  pageNumber: number;
  name: string;
  output: { width: number; height: number };
  subjectMask?: CommitResult;
  variations: ProductSceneVariation[];
}

export interface ProductSceneCandidate {
  outputIndex: number;
  pageNumber: number;
  history: unknown;
  historyIndex: number;
  historyLength: number;
  targets: ProductSceneTarget[];
  failures: Array<{ outputId: string; name: string }>;
}

interface ResolvedTarget {
  before: DesignerElement;
  output: DesignerOutput;
  outputId: string;
  outputIndex: number;
  pageNumber: number;
  name: string;
}

export const buildProductScenePrompt = ({ style, prompt }: ProductSceneRequest): string => {
  const direction = {
    minimalist: 'a clean minimalist studio with restrained neutral colors and generous negative space',
    luxury: 'a premium luxury advertising set with refined materials, controlled highlights and elegant depth',
    promotional: 'a bold high-conversion promotional advertising set with energetic color and clear space for campaign copy',
    lifestyle: 'a believable lifestyle environment that naturally complements the product and its likely use',
  }[style];
  return [
    `Create ${direction} around the supplied product.`,
    'Generate only the background, surface, environment, lighting and realistic contact shadows.',
    'Match the product perspective, scale, colors and composition. Keep the product area unchanged.',
    'Do not add text, letters, logos, watermarks, borders, people, extra products or duplicate objects.',
    prompt?.trim() ? `Additional art direction: ${prompt.trim()}` : '',
  ].filter(Boolean).join(' ');
};

const hasExistingMask = (element: DesignerElement) =>
  !!element.maskSrc && element.maskEnabled !== false;

const getActiveTarget = (store: Store, elementId: string): ResolvedTarget & { state: ReturnType<Store['getState']> } => {
  const state = store.getState();
  const output = state.doc.outputs[state.currentOutput] as DesignerOutput;
  if (!output || !('children' in output)) throw new Error('Product scenes require a static design.');
  const before = pageChildren(output, state.currentPage).find((element) => element.id === elementId);
  if (!before?.src || before.type !== 'image') throw new Error('Select an image to generate a product scene.');
  return {
    state,
    before,
    output,
    outputId: output.id,
    outputIndex: state.currentOutput,
    pageNumber: state.currentPage,
    name: output.name,
  };
};

const findLinkedTarget = (
  active: ResolvedTarget & { state: ReturnType<Store['getState']> },
  outputIndex: number
): ResolvedTarget | undefined => {
  if (outputIndex === active.outputIndex) {
    const { state: _state, ...target } = active;
    return target;
  }
  const output = active.state.doc.outputs[outputIndex] as DesignerOutput;
  if (!output || !('children' in output) || output.frozen || !active.before.originId) return undefined;
  const before = pageChildren(output, active.pageNumber).find(
    (element) => element.type === 'image' && !!element.src && element.originId === active.before.originId
  );
  if (!before || before.src !== active.before.src || hasExistingMask(before) !== hasExistingMask(active.before)) return undefined;
  return {
    before,
    output,
    outputId: output.id,
    outputIndex,
    pageNumber: active.pageNumber,
    name: output.name,
  };
};

export const listProductSceneFormats = (store: Store, elementId: string): ProductSceneFormat[] => {
  try {
    const active = getActiveTarget(store, elementId);
    if (active.output.frozen) return [];
    return active.state.doc.outputs.flatMap((_output, outputIndex) => {
      const target = findLinkedTarget(active, outputIndex);
      return target ? [{
        id: target.outputId,
        name: target.name,
        width: target.output.width,
        height: target.output.height,
      }] : [];
    });
  } catch {
    return [];
  }
};

const resolveTargets = (
  store: Store,
  elementId: string,
  targetOutputIds?: string[]
): { active: ResolvedTarget & { state: ReturnType<Store['getState']> }; targets: ResolvedTarget[] } => {
  const active = getActiveTarget(store, elementId);
  if (active.output.frozen) throw new Error('This format is frozen. Unfreeze it to edit.');
  const ids = Array.from(new Set([
    active.outputId,
    ...(targetOutputIds ?? []).filter((id) => id !== active.outputId),
  ]));
  if (ids.length > MAX_PRODUCT_SCENE_FORMATS_PER_RUN) {
    throw new Error(`Choose up to ${MAX_PRODUCT_SCENE_FORMATS_PER_RUN} formats per product scene run.`);
  }
  const targets = ids.map((outputId) => {
    const outputIndex = active.state.doc.outputs.findIndex((output) => output.id === outputId);
    const target = outputIndex >= 0 ? findLinkedTarget(active, outputIndex) : undefined;
    if (!target) throw new Error('Every selected format must contain an editable linked copy of the product with compatible cutout state.');
    return target;
  });
  return { active, targets };
};

const candidateIsCurrent = (store: Store, candidate: ProductSceneCandidate): boolean => {
  const state = store.getState();
  if (state.currentOutput !== candidate.outputIndex || state.currentPage !== candidate.pageNumber ||
    state.history !== candidate.history || state.historyIndex !== candidate.historyIndex ||
    state.history.length !== candidate.historyLength) return false;
  return candidate.targets.every((target) => {
    const output = state.doc.outputs[target.outputIndex] as DesignerOutput;
    if (!output || !('children' in output) || output.id !== target.outputId ||
      output.width !== target.output.width || output.height !== target.output.height) return false;
    const current = pageChildren(output, target.pageNumber).find((element) => element.id === target.before.id);
    return current === target.before && staticMediaMatches(target.before, current);
  });
};

const cleanupFile = async (fetch: FetchLike, fileId?: string) => {
  if (!fileId) return;
  try {
    await fetch('/media/outpaint/cleanup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileId }),
    });
  } catch {
    // Best-effort cleanup must not mask generation or editing failures.
  }
};

const cleanupProductSceneTarget = async (
  fetch: FetchLike,
  target: ProductSceneTarget,
  retained?: { variationId?: string; keepSubjectMask?: boolean }
): Promise<void> => {
  const retainedVariation = target.variations.find((item) => item.id === retained?.variationId);
  await Promise.all([
    ...target.variations.filter((item) => item !== retainedVariation).map((item) => cleanupFile(fetch, item.fileId)),
    retained?.keepSubjectMask ? Promise.resolve() : cleanupFile(fetch, target.subjectMask?.fileId),
  ]);
};

export const cleanupProductSceneCandidate = async (
  fetch: FetchLike,
  candidate: ProductSceneCandidate,
  retained?: { variationIds?: Record<string, string>; keepSubjectMask?: boolean }
): Promise<void> => {
  await Promise.all(candidate.targets.map((target) => cleanupProductSceneTarget(fetch, target, {
    variationId: retained?.variationIds?.[target.outputId],
    keepSubjectMask: retained?.keepSubjectMask,
  })));
};

const drawProduct = (
  context: CanvasRenderingContext2D,
  product: HTMLCanvasElement,
  element: DesignerElement
) => {
  context.save();
  context.translate(element.x, element.y);
  if (element.rotation) context.rotate(element.rotation * Math.PI / 180);
  if (element.flipX || element.flipY) {
    context.translate(element.width / 2, element.height / 2);
    context.scale(element.flipX ? -1 : 1, element.flipY ? -1 : 1);
    context.translate(-element.width / 2, -element.height / 2);
  }
  context.drawImage(product, 0, 0, element.width, element.height);
  context.restore();
};

const makeCanvas = (width: number, height: number): { canvas: HTMLCanvasElement; context: CanvasRenderingContext2D } => {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Could not create the product scene canvas.');
  return { canvas, context };
};

export const opaqueInteriorAlpha = (alpha: number): number => alpha === 255 ? 255 : 0;

const opaqueProductKnockout = (productPage: HTMLCanvasElement): HTMLCanvasElement => {
  const { canvas, context } = makeCanvas(productPage.width, productPage.height);
  context.drawImage(productPage, 0, 0);
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
  for (let offset = 3; offset < pixels.data.length; offset += 4) {
    pixels.data[offset] = opaqueInteriorAlpha(pixels.data[offset]);
  }
  context.putImageData(pixels, 0, 0);
  return canvas;
};

const encodePair = (source: HTMLCanvasElement, mask: HTMLCanvasElement): { imageUrl: string; maskUrl: string } => {
  let imageUrl: string;
  let maskUrl: string;
  try {
    imageUrl = source.toDataURL('image/png');
    maskUrl = mask.toDataURL('image/png');
  } catch {
    throw new Error('The product scene is too large for this browser. Choose a smaller format.');
  }
  const encodedLength = (value: string) => value.slice(value.indexOf(',') + 1).length;
  const maxEncodedLength = Math.floor(IMAGE_SOURCE_MAX_BYTES / 3 * 4);
  if (encodedLength(imageUrl) > maxEncodedLength || encodedLength(maskUrl) > maxEncodedLength ||
    imageUrl.length + maskUrl.length > 45 * 1024 * 1024) {
    throw new Error('The product scene exceeds the image upload limit. Choose a smaller format.');
  }
  return { imageUrl, maskUrl };
};

export const prepareProductScene = async (
  { fetch, store, elementId }: { fetch: FetchLike; store: Store; elementId: string },
  request: ProductSceneRequest
): Promise<ProductSceneCandidate> => {
  const { active, targets: resolvedTargets } = resolveTargets(store, elementId, request.targetOutputIds);
  const candidate: ProductSceneCandidate = {
    outputIndex: active.outputIndex,
    pageNumber: active.pageNumber,
    history: active.state.history,
    historyIndex: active.state.historyIndex,
    historyLength: active.state.history.length,
    targets: [],
    failures: [],
  };
  const prompt = buildProductScenePrompt(request);

  try {
    let removal: Awaited<ReturnType<typeof aiRemoveBackground>>;
    let originalSubject: string | undefined;
    if (!hasExistingMask(active.before)) {
      removal = await aiRemoveBackground({ fetch, store, elementId, storeArtifact: false });
      if (!removal) throw new Error('The design changed while the product was being extracted. Please try again.');
      originalSubject = await originalSubjectWithAlpha(active.before.src!, removal.asset.url);
    }

    for (const resolved of resolvedTargets) {
      const before = resolved.before;
      const target: ProductSceneTarget = {
        before,
        outputId: resolved.outputId,
        outputIndex: resolved.outputIndex,
        pageNumber: resolved.pageNumber,
        name: resolved.name,
        output: { width: resolved.output.width, height: resolved.output.height },
        variations: [],
      };
      candidate.targets.push(target);
      try {
        const frame: BackgroundRemovalMaskFrame & { x: number; y: number } = {
          x: before.x,
          y: before.y,
          width: before.width,
          height: before.height,
          crop: before.crop,
          fitMode: before.fitMode,
          focalPoint: before.focalPoint,
        };
        let naturalWidth = before.naturalWidth;
        let naturalHeight = before.naturalHeight;
        if (!naturalWidth || !naturalHeight) {
          const source = await loadMaskImage(before.src!);
          naturalWidth = source.naturalWidth;
          naturalHeight = source.naturalHeight;
        }
        const sourceNatural = { width: naturalWidth, height: naturalHeight };
        let productFrame: HTMLCanvasElement;

        if (hasExistingMask(before)) {
          const rasterized = await rasterizeMediaFrame({ sourceUrl: before.src!, sourceNatural, frame });
          const mask = await loadMaskImage(before.maskSrc!);
          const context = rasterized.canvas.getContext('2d');
          if (!context) throw new Error('Could not read the product cutout.');
          context.globalCompositeOperation = 'destination-in';
          context.drawImage(mask, 0, 0, rasterized.canvas.width, rasterized.canvas.height);
          productFrame = rasterized.canvas;
        } else {
          if (!removal || !originalSubject) throw new Error('The product could not be extracted.');
          productFrame = (await rasterizeMediaFrame({ sourceUrl: originalSubject, sourceNatural, frame })).canvas;
          target.subjectMask = await uploadBackgroundRemovalMask({
            fetch,
            source: {
              ...removal.source,
              naturalWidth: sourceNatural.width,
              naturalHeight: sourceNatural.height,
            },
            cutout: removal.asset,
            frame,
            id: before.id,
          });
        }

        const productPage = makeCanvas(target.output.width, target.output.height);
        drawProduct(productPage.context, productFrame, before);
        const productKnockout = opaqueProductKnockout(productPage.canvas);
        const sourcePage = makeCanvas(target.output.width, target.output.height);
        sourcePage.context.fillStyle = '#f4f4f4';
        sourcePage.context.fillRect(0, 0, target.output.width, target.output.height);
        sourcePage.context.drawImage(productPage.canvas, 0, 0);
        const inpaintMask = makeCanvas(target.output.width, target.output.height);
        inpaintMask.context.fillStyle = '#ffffff';
        inpaintMask.context.fillRect(0, 0, target.output.width, target.output.height);
        inpaintMask.context.globalCompositeOperation = 'destination-out';
        inpaintMask.context.drawImage(productKnockout, 0, 0);
        inpaintMask.context.globalCompositeOperation = 'destination-over';
        inpaintMask.context.fillStyle = '#000000';
        inpaintMask.context.fillRect(0, 0, target.output.width, target.output.height);
        inpaintMask.context.globalCompositeOperation = 'source-over';
        const { imageUrl, maskUrl } = encodePair(sourcePage.canvas, inpaintMask.canvas);

        const generate = async (index: number): Promise<ProductSceneVariation> => {
          const response = await fetch('/media/inpaint', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ imageUrl, maskUrl, prompt, storeArtifact: false }),
          });
          if (!response.ok) throw new Error(await readErrorMessage(response, 'Product background generation failed'));
          const data = await response.json() as { url?: string };
          if (!data.url) throw new Error('Product background generation returned no result.');
          const generated = await loadMaskImage(data.url);
          const background = makeCanvas(target.output.width, target.output.height);
          background.context.drawImage(generated, 0, 0, target.output.width, target.output.height);
          background.context.globalCompositeOperation = 'destination-out';
          background.context.drawImage(productKnockout, 0, 0);
          background.context.globalCompositeOperation = 'source-over';
          const uploaded = await commitCanvas(
            background.canvas,
            `${resolved.outputId}:${before.id}:product-scene:${index}`,
            fetch
          );
          if (!uploaded) throw new Error('The generated background could not be saved.');
          try {
            const preview = makeCanvas(target.output.width, target.output.height);
            preview.context.drawImage(background.canvas, 0, 0);
            preview.context.drawImage(productPage.canvas, 0, 0);
            return {
              id: `${target.outputId}:variation-${index + 1}`,
              backgroundUrl: uploaded.src,
              fileId: uploaded.fileId,
              previewUrl: preview.canvas.toDataURL('image/jpeg', 0.88),
            };
          } catch (cause) {
            await cleanupFile(fetch, uploaded.fileId);
            throw cause;
          }
        };

        const settled = await Promise.allSettled([0, 1, 2].map(generate));
        target.variations = settled.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []);
        if (!target.variations.length) {
          const firstError = settled.find((result) => result.status === 'rejected') as PromiseRejectedResult | undefined;
          throw new Error(firstError?.reason?.message || `No product backgrounds could be generated for ${target.name}.`);
        }
      } catch (cause) {
        if (resolved.outputIndex === active.outputIndex) throw cause;
        candidate.targets = candidate.targets.filter((item) => item !== target);
        candidate.failures.push({ outputId: target.outputId, name: target.name });
        await cleanupProductSceneTarget(fetch, target);
      }
    }
    if (!candidate.targets.length) throw new Error('No product backgrounds could be generated. Please try again.');
  } catch (cause) {
    await cleanupProductSceneCandidate(fetch, candidate);
    throw cause;
  }

  if (!candidateIsCurrent(store, candidate)) {
    await cleanupProductSceneCandidate(fetch, candidate);
    throw new Error('The design changed while the product backgrounds were being prepared. Please try again.');
  }
  return candidate;
};

export const productSceneBackgroundIndex = (
  children: DesignerElement[],
  productIndex: number,
  output: { width: number; height: number }
): number => {
  let index = 0;
  for (let position = 0; position < productIndex; position++) {
    const element = children[position];
    const fullBleedBackdrop = (element.type === 'image' || element.type === 'shape') &&
      !element.hidden && (element.opacity ?? 1) > 0 &&
      element.x <= 0 && element.y <= 0 &&
      element.x + element.width >= output.width && element.y + element.height >= output.height;
    if (!fullBleedBackdrop) break;
    index = position + 1;
  }
  return index;
};

export const applyProductScene = async ({
  fetch,
  store,
  candidate,
  variationIds,
}: {
  fetch: FetchLike;
  store: Store;
  candidate: ProductSceneCandidate;
  variationIds: Record<string, string>;
}): Promise<boolean> => {
  if (!candidateIsCurrent(store, candidate) || candidate.targets.some((target) =>
    !target.variations.some((variation) => variation.id === variationIds[target.outputId])
  )) {
    await cleanupProductSceneCandidate(fetch, candidate);
    return false;
  }
  const state = store.getState();
  const outputs = [...state.doc.outputs];
  const sceneId = candidate.targets[0]?.before.productSceneId || genId();

  for (const target of candidate.targets) {
    const variation = target.variations.find((item) => item.id === variationIds[target.outputId])!;
    const output = outputs[target.outputIndex] as DesignerOutput;
    const children = pageChildren(output, target.pageNumber);
    const previousSceneId = target.before.productSceneId;
    const retainedChildren = children.filter((element) =>
      element.id === target.before.id || !(
        previousSceneId && element.productSceneId === previousSceneId &&
        element.productSceneProductId === target.before.id
      )
    );
    const productIndex = retainedChildren.findIndex((element) => element.id === target.before.id);
    if (productIndex < 0) {
      await cleanupProductSceneCandidate(fetch, candidate);
      return false;
    }
    const background: DesignerElement = {
      id: genId(),
      type: 'image',
      name: 'AI product background',
      x: 0,
      y: 0,
      width: target.output.width,
      height: target.output.height,
      rotation: 0,
      opacity: 1,
      locked: false,
      hidden: false,
      src: variation.backgroundUrl,
      fileId: variation.fileId,
      naturalWidth: target.output.width,
      naturalHeight: target.output.height,
      fitMode: 'cover',
      productSceneId: sceneId,
      productSceneProductId: target.before.id,
    };
    const product = {
      ...(target.subjectMask ? {
        ...retainedChildren[productIndex],
        originalSrc: target.before.src,
        originalFileId: target.before.fileId,
        maskSrc: target.subjectMask.src,
        maskFileId: target.subjectMask.fileId,
        maskEnabled: true,
        smartFilters: undefined,
      } : retainedChildren[productIndex]),
      productSceneId: sceneId,
    };
    const nextChildren = retainedChildren.map((element, index) => index === productIndex ? product : element);
    nextChildren.splice(productSceneBackgroundIndex(retainedChildren, productIndex, target.output), 0, background);
    outputs[target.outputIndex] = withPageChildren(output, target.pageNumber, nextChildren);
  }

  if (!state.setDoc({ ...state.doc, version: DESIGNER_DOC_VERSION, outputs })) {
    await cleanupProductSceneCandidate(fetch, candidate);
    return false;
  }
  store.getState().pushHistory('generate_product_background');
  await cleanupProductSceneCandidate(fetch, candidate, { variationIds, keepSubjectMask: true });
  return true;
};
