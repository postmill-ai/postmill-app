'use client';

import React, { FC, useMemo } from 'react';
import { Layer, Stage } from 'react-konva';
import { CanvasElements } from './elements';
import type { BackgroundRemovalAsset } from './background-removal';
import { stickerExportOutput, type StickerSettings } from './sticker-preset';

export const StickerPreview: FC<{
  asset: BackgroundRemovalAsset;
  settings: StickerSettings;
}> = ({ asset, settings }) => {
  const output = useMemo(() => {
    const full = stickerExportOutput(asset, settings);
    const scale = Math.min(1, 360 / full.width, 280 / full.height);
    return {
      ...full,
      width: Math.max(1, Math.round(full.width * scale)),
      height: Math.max(1, Math.round(full.height * scale)),
      children: full.children.map((element) => ({
        ...element,
        x: element.x * scale,
        y: element.y * scale,
        width: element.width * scale,
        height: element.height * scale,
        mask: element.mask
          ? { ...element.mask, cornerRadius: element.mask.cornerRadius === undefined ? undefined : element.mask.cornerRadius * scale }
          : undefined,
        styles: element.styles?.map((style) => ({
          ...style,
          size: style.size === undefined ? undefined : style.size * scale,
          distance: style.distance === undefined ? undefined : style.distance * scale,
          depth: style.depth === undefined ? undefined : style.depth * scale,
          soften: style.soften === undefined ? undefined : style.soften * scale,
        })),
      })),
    };
  }, [asset, settings]);

  return (
    <div
      data-testid="sticker-preview"
      className="min-h-[280px] rounded-md border border-studioBorder flex items-center justify-center overflow-hidden"
      style={{
        backgroundImage: 'repeating-conic-gradient(var(--studio-border) 0% 25%, var(--new-bgColorInner) 0% 50%)',
        backgroundSize: '16px 16px',
      }}
    >
      <Stage width={output.width} height={output.height} pixelRatio={1}>
        <Layer>
          <CanvasElements elements={output.children} interactive={false} onSelect={() => {}} />
        </Layer>
      </Stage>
    </div>
  );
};
