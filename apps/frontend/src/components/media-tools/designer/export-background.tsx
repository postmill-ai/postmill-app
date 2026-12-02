'use client';

import React, { FC } from 'react';
import { Image as KonvaImage } from 'react-konva';
import { computeCoverCrop } from '@postmill-ai/nestjs-libraries/media/designer-doc/media-geometry';

interface ExportBackgroundImageProps {
  image: HTMLImageElement;
  width: number;
  height: number;
  focalPoint?: { x: number; y: number };
  loadFailed?: boolean;
}

export interface BackgroundImageLoadResult {
  image: HTMLImageElement;
  failed: boolean;
}

export const loadBackgroundImage = (
  src: string,
  timeoutMs = 5000
): Promise<BackgroundImageLoadResult> => new Promise((resolve) => {
  const image = new Image();
  let settled = false;
  const done = (failed: boolean) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    image.onload = null;
    image.onerror = null;
    resolve({ image, failed });
  };
  const timer = setTimeout(() => done(true), timeoutMs);
  image.crossOrigin = 'anonymous';
  image.onload = () => done(false);
  image.onerror = () => done(true);
  image.src = src;
});

export const isRenderableImage = (
  image: HTMLImageElement | null,
  loadFailed = false
): image is HTMLImageElement => !!image && image.complete && !loadFailed;

export const ExportBackgroundImage: FC<ExportBackgroundImageProps> = ({
  image,
  width,
  height,
  focalPoint,
  loadFailed = false,
}) => {
  if (!isRenderableImage(image, loadFailed)) return null;

  return (
    <KonvaImage
      image={image}
      x={0}
      y={0}
      width={width}
      height={height}
      crop={computeCoverCrop(
        image.naturalWidth || width,
        image.naturalHeight || height,
        width,
        height,
        focalPoint
      )}
      listening={false}
    />
  );
};
