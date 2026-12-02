'use client';

import React, { FC } from 'react';
import { Image as KonvaImage } from 'react-konva';
import { computeCoverCrop } from '@postmill-ai/nestjs-libraries/media/designer-doc/media-geometry';

interface ExportBackgroundImageProps {
  image: HTMLImageElement;
  width: number;
  height: number;
  focalPoint?: { x: number; y: number };
}

export const isRenderableImage = (
  image: HTMLImageElement | null
): image is HTMLImageElement =>
  !!image && image.complete && image.naturalWidth > 0 && image.naturalHeight > 0;

export const ExportBackgroundImage: FC<ExportBackgroundImageProps> = ({
  image,
  width,
  height,
  focalPoint,
}) => {
  if (!isRenderableImage(image)) return null;

  return (
    <KonvaImage
      image={image}
      x={0}
      y={0}
      width={width}
      height={height}
      crop={computeCoverCrop(
        image.naturalWidth,
        image.naturalHeight,
        width,
        height,
        focalPoint
      )}
      listening={false}
    />
  );
};
