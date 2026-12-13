'use client';

import React from 'react';
import { createRoot } from 'react-dom/client';
import { Layer, Rect, Stage } from 'react-konva';
import type Konva from 'konva';
import type {
  DesignerDoc,
  DesignerOutput,
  SymbolDefinition,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.schema';
import { pageChildren } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.pages';
import { CanvasElements, gradientFillProps } from './elements';
import { ExportBackgroundImage, isRenderableImage, loadBackgroundImage } from './export-background';
import { getThumbnailDataUrl } from './stage-thumbnail';
import { textureFillProps } from './textures';

const preloadImages = (output: DesignerOutput): Promise<void> => {
  const srcs = new Set<string>();
  output.children.forEach((element) => {
    if (element.type === 'image' && element.src) srcs.add(element.src);
  });
  if (!srcs.size) return Promise.resolve();
  return Promise.all(
    Array.from(srcs).map(
      (src) =>
        new Promise<void>((resolve) => {
          const image = new Image();
          const done = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(done, 5000);
          image.crossOrigin = 'anonymous';
          image.onload = done;
          image.onerror = done;
          image.src = src;
        })
    )
  ).then(() => undefined);
};

interface RenderLifecycle {
  host: HTMLDivElement;
  root: ReturnType<typeof createRoot>;
  stageRef: React.RefObject<Konva.Stage | null>;
}

const createLifecycle = (): RenderLifecycle => {
  const host = document.createElement('div');
  host.style.position = 'fixed';
  host.style.left = '-100000px';
  host.style.top = '0';
  host.style.pointerEvents = 'none';
  document.body.appendChild(host);
  return {
    host,
    root: createRoot(host),
    stageRef: React.createRef<Konva.Stage>(),
  };
};

let sharedLifecycle: RenderLifecycle | undefined;
let thumbnailQueue: Promise<void> = Promise.resolve();

const renderWithLifecycle = async (
  output: DesignerOutput,
  symbols: SymbolDefinition[] | undefined,
  captureMaxDim: number,
  stageMaxDim: number | undefined,
  lifecycle: RenderLifecycle,
  temporary: boolean
): Promise<string | undefined> => {
  await preloadImages(output);
  const { host, root, stageRef } = lifecycle;
  const stageScale = stageMaxDim === undefined
    ? 1
    : Math.min(1, stageMaxDim / Math.max(output.width, output.height));
  const stageWidth = Math.max(1, Math.round(output.width * stageScale));
  const stageHeight = Math.max(1, Math.round(output.height * stageScale));
  const bg = output.bg;
  const bgGrad =
    bg?.type === 'gradient' ? gradientFillProps(bg.gradient, output.width, output.height) : {};
  const solidBg =
    bg?.type === 'gradient' ? undefined : bg?.color || output.background || '#ffffff';
  const bgImageSrc = bg?.type === 'image' ? bg.src : undefined;
  const bgImage = bgImageSrc ? await loadBackgroundImage(bgImageSrc) : null;
  const bgTexture = bg?.texture ? textureFillProps(bg.texture) : null;

  try {
    await new Promise<void>((resolve) => {
      root.render(
        <Stage
          ref={stageRef}
          width={stageWidth}
          height={stageHeight}
          scaleX={stageWidth / output.width}
          scaleY={stageHeight / output.height}
          pixelRatio={1}
        >
          <Layer>
            <Rect
              x={0}
              y={0}
              width={output.width}
              height={output.height}
              fill={solidBg}
              {...bgGrad}
            />
            {bg?.type === 'image' && bgImage && isRenderableImage(bgImage.image, bgImage.failed) && (
              <ExportBackgroundImage
                image={bgImage.image}
                loadFailed={bgImage.failed}
                width={output.width}
                height={output.height}
                focalPoint={bg.focalPoint}
              />
            )}
            {bgTexture && (
              <Rect
                x={0}
                y={0}
                width={output.width}
                height={output.height}
                {...bgTexture}
                listening={false}
              />
            )}
            <CanvasElements elements={output.children} symbols={symbols} onSelect={() => {}} />
          </Layer>
        </Stage>
      );
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });

    const stage = stageRef.current;
    if (!stage) return undefined;
    stage.draw();
    return getThumbnailDataUrl(stage.toCanvas(), captureMaxDim);
  } finally {
    if (temporary) {
      root.unmount();
      host.remove();
    }
  }
};

export const renderOutputThumbnail = (
  output: DesignerOutput,
  symbols?: SymbolDefinition[],
  maxDim = 96
): Promise<string | undefined> => {
  const run = thumbnailQueue.then(() => {
    sharedLifecycle ??= createLifecycle();
    return renderWithLifecycle(output, symbols, maxDim, maxDim, sharedLifecycle, false);
  });
  thumbnailQueue = run.then(() => undefined, () => undefined);
  return run;
};

export const renderLibraryPreview = (
  output: DesignerOutput,
  symbols?: SymbolDefinition[]
): Promise<string | undefined> => {
  const lifecycle = createLifecycle();
  return renderWithLifecycle(output, symbols, 300, undefined, lifecycle, true);
};

export const renderDesignLibraryPreview = async (
  doc: DesignerDoc
): Promise<string | undefined> => {
  try {
    const first = doc.outputs[0] as DesignerOutput | undefined;
    return first && 'children' in first
      ? await renderLibraryPreview(
          { ...first, children: pageChildren(first, 0) },
          doc.symbols
        )
      : undefined;
  } catch {
    return undefined;
  }
};
