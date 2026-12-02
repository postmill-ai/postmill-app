'use client';

import { genId } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.migrate';
import { pageChildren, withPageChildren } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.pages';
import { IMAGE_SOURCE_MAX_BYTES } from '@postmill-ai/nestjs-libraries/media/image-source.limits';
import type { DesignerElement, DesignerOutput } from './designer.store';
import { aiRemoveBackground, readErrorMessage, staticMediaMatches } from './ai-image-actions';
import { loadMaskImage, uploadBackgroundRemovalMask, type BackgroundRemovalMaskFrame } from './background-removal-mask';
import { originalSubjectWithAlpha, rasterizeMediaFrame } from './image-edit-pixels';
import { commitCanvas, type CommitResult } from './raster-layers';

export const PRODUCT_SCENE_STYLES = ['minimalist', 'luxury', 'promotional', 'lifestyle'] as const;
export type ProductSceneStyle = typeof PRODUCT_SCENE_STYLES[number];

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
type Store = ReturnType<typeof import('./designer.store').createDesignerStore>;

export interface ProductSceneRequest {
  style: ProductSceneStyle;
  prompt?: string;
}

export interface ProductSceneVariation {
  id: string;
  backgroundUrl: string;
  fileId?: string;
  previewUrl: string;
}

export interface ProductSceneCandidate {
  before: DesignerElement;
  outputIndex: number;
  pageNumber: number;
  history: unknown;
  historyIndex: number;
  historyLength: number;
  output: { width: number; height: number };
  subjectMask?: CommitResult;
  variations: ProductSceneVariation[];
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

const getTarget = (store: Store, elementId: string) => {
  const state = store.getState();
  const output = state.doc.outputs[state.currentOutput] as DesignerOutput;
  if (!output || !('children' in output)) throw new Error('Product scenes require a static design.');
  const before = pageChildren(output, state.currentPage).find((element) => element.id === elementId);
  if (!before?.src || before.type !== 'image') throw new Error('Select an image to generate a product scene.');
  return { state, output, before };
};

const candidateIsCurrent = (store: Store, candidate: ProductSceneCandidate): boolean => {
  const state = store.getState();
  if (state.currentOutput !== candidate.outputIndex || state.currentPage !== candidate.pageNumber ||
    state.history !== candidate.history || state.historyIndex !== candidate.historyIndex ||
    state.history.length !== candidate.historyLength) return false;
  const output = state.doc.outputs[state.currentOutput] as DesignerOutput;
  const current = output && 'children' in output
    ? pageChildren(output, state.currentPage).find((element) => element.id === candidate.before.id)
    : undefined;
  return current === candidate.before && staticMediaMatches(candidate.before, current);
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

export const cleanupProductSceneCandidate = async (
  fetch: FetchLike,
  candidate: ProductSceneCandidate,
  retained?: { variationId?: string; keepSubjectMask?: boolean }
): Promise<void> => {
  const retainedVariation = candidate.variations.find((item) => item.id === retained?.variationId);
  await Promise.all([
    ...candidate.variations.filter((item) => item !== retainedVariation).map((item) => cleanupFile(fetch, item.fileId)),
    retained?.keepSubjectMask ? Promise.resolve() : cleanupFile(fetch, candidate.subjectMask?.fileId),
  ]);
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
  const { state, output, before } = getTarget(store, elementId);
  const outputIndex = state.currentOutput;
  const pageNumber = state.currentPage;
  const history = state.history;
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
  let subjectMask: CommitResult | undefined;

  if (before.maskSrc && before.maskEnabled !== false) {
    const rasterized = await rasterizeMediaFrame({ sourceUrl: before.src!, sourceNatural, frame });
    const mask = await loadMaskImage(before.maskSrc);
    const context = rasterized.canvas.getContext('2d');
    if (!context) throw new Error('Could not read the product cutout.');
    context.globalCompositeOperation = 'destination-in';
    context.drawImage(mask, 0, 0, rasterized.canvas.width, rasterized.canvas.height);
    productFrame = rasterized.canvas;
  } else {
    const removal = await aiRemoveBackground({ fetch, store, elementId });
    if (!removal) throw new Error('The design changed while the product was being extracted. Please try again.');
    const originalSubject = await originalSubjectWithAlpha(before.src!, removal.asset.url);
    productFrame = (await rasterizeMediaFrame({ sourceUrl: originalSubject, sourceNatural, frame })).canvas;
    subjectMask = await uploadBackgroundRemovalMask({
      fetch,
      source: { ...removal.source, naturalWidth: sourceNatural.width, naturalHeight: sourceNatural.height },
      cutout: removal.asset,
      frame,
      id: before.id,
    });
  }

  let productPage: ReturnType<typeof makeCanvas>;
  let productKnockout: HTMLCanvasElement;
  let imageUrl: string;
  let maskUrl: string;
  try {
    productPage = makeCanvas(output.width, output.height);
    drawProduct(productPage.context, productFrame, before);
    productKnockout = opaqueProductKnockout(productPage.canvas);
    const sourcePage = makeCanvas(output.width, output.height);
    sourcePage.context.fillStyle = '#f4f4f4';
    sourcePage.context.fillRect(0, 0, output.width, output.height);
    sourcePage.context.drawImage(productPage.canvas, 0, 0);
    const inpaintMask = makeCanvas(output.width, output.height);
    inpaintMask.context.fillStyle = '#ffffff';
    inpaintMask.context.fillRect(0, 0, output.width, output.height);
    inpaintMask.context.globalCompositeOperation = 'destination-out';
    inpaintMask.context.drawImage(productKnockout, 0, 0);
    inpaintMask.context.globalCompositeOperation = 'destination-over';
    inpaintMask.context.fillStyle = '#000000';
    inpaintMask.context.fillRect(0, 0, output.width, output.height);
    inpaintMask.context.globalCompositeOperation = 'source-over';
    ({ imageUrl, maskUrl } = encodePair(sourcePage.canvas, inpaintMask.canvas));
  } catch (cause) {
    await cleanupFile(fetch, subjectMask?.fileId);
    throw cause;
  }
  const prompt = buildProductScenePrompt(request);

  const generate = async (index: number): Promise<ProductSceneVariation> => {
    const response = await fetch('/media/inpaint', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageUrl, maskUrl, prompt }),
    });
    if (!response.ok) throw new Error(await readErrorMessage(response, 'Product background generation failed'));
    const data = await response.json() as { url?: string };
    if (!data.url) throw new Error('Product background generation returned no result.');
    const generated = await loadMaskImage(data.url);
    const background = makeCanvas(output.width, output.height);
    background.context.drawImage(generated, 0, 0, output.width, output.height);
    background.context.globalCompositeOperation = 'destination-out';
    background.context.drawImage(productKnockout, 0, 0);
    background.context.globalCompositeOperation = 'source-over';
    const uploaded = await commitCanvas(background.canvas, `${before.id}:product-scene:${index}`, fetch);
    if (!uploaded) throw new Error('The generated background could not be saved.');
    try {
      const preview = makeCanvas(output.width, output.height);
      preview.context.drawImage(background.canvas, 0, 0);
      preview.context.drawImage(productPage.canvas, 0, 0);
      return {
        id: `variation-${index + 1}`,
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
  const variations = settled.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []);
  const candidate: ProductSceneCandidate = {
    before,
    outputIndex,
    pageNumber,
    history,
    historyIndex: state.historyIndex,
    historyLength: state.history.length,
    output: { width: output.width, height: output.height },
    subjectMask,
    variations,
  };
  if (!variations.length) {
    await cleanupProductSceneCandidate(fetch, candidate);
    const firstError = settled.find((result) => result.status === 'rejected') as PromiseRejectedResult | undefined;
    throw new Error(firstError?.reason?.message || 'No product backgrounds could be generated. Please try again.');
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
    if (element.type === 'image' && !element.hidden && (element.opacity ?? 1) > 0 &&
      element.x <= 0 && element.y <= 0 &&
      element.width >= output.width && element.height >= output.height) {
      index = position + 1;
    }
  }
  return index;
};

export const applyProductScene = async ({
  fetch,
  store,
  candidate,
  variationId,
}: {
  fetch: FetchLike;
  store: Store;
  candidate: ProductSceneCandidate;
  variationId: string;
}): Promise<boolean> => {
  const variation = candidate.variations.find((item) => item.id === variationId);
  if (!variation || !candidateIsCurrent(store, candidate)) {
    await cleanupProductSceneCandidate(fetch, candidate);
    return false;
  }
  const state = store.getState();
  const output = state.doc.outputs[candidate.outputIndex] as DesignerOutput;
  const children = pageChildren(output, candidate.pageNumber);
  const productIndex = children.findIndex((element) => element.id === candidate.before.id);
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
    width: candidate.output.width,
    height: candidate.output.height,
    rotation: 0,
    opacity: 1,
    locked: false,
    hidden: false,
    src: variation.backgroundUrl,
    fileId: variation.fileId,
    naturalWidth: candidate.output.width,
    naturalHeight: candidate.output.height,
    fitMode: 'cover',
  };
  const product = candidate.subjectMask ? {
    ...children[productIndex],
    originalSrc: candidate.before.src,
    originalFileId: candidate.before.fileId,
    maskSrc: candidate.subjectMask.src,
    maskFileId: candidate.subjectMask.fileId,
    maskEnabled: true,
    smartFilters: undefined,
  } : children[productIndex];
  const nextChildren = children.map((element, index) => index === productIndex ? product : element);
  nextChildren.splice(productSceneBackgroundIndex(children, productIndex, candidate.output), 0, background);
  const nextOutput = withPageChildren(output, candidate.pageNumber, nextChildren);
  const outputs = [...state.doc.outputs];
  outputs[candidate.outputIndex] = nextOutput;
  if (!state.setDoc({ ...state.doc, outputs })) {
    await cleanupProductSceneCandidate(fetch, candidate);
    return false;
  }
  store.getState().pushHistory('Generate product background');
  await cleanupProductSceneCandidate(fetch, candidate, {
    variationId,
    keepSubjectMask: !!candidate.subjectMask,
  });
  return true;
};
