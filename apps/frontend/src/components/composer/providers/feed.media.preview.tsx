'use client';

import { FC, useState } from 'react';
import { clsx } from 'clsx';
import { VideoOrImage } from '@postmill-ai/react/helpers/video.or.image';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import {
  getValidMediaDimensions,
  hasValidMediaDimensions,
  MediaDimensions,
} from '@postmill-ai/frontend/components/composer/media';
import type { DesignMedia } from '@postmill-ai/frontend/components/composer/design-format-matching';
import {
  getFeedMediaRatio,
  isFeedMediaCroppedToPortrait,
} from '@postmill-ai/frontend/components/composer/providers/feed.media';

export const FeedMediaPreview: FC<{
  images: DesignMedia[];
  channel: 'Facebook' | 'LinkedIn';
  resolveUrl: (path: string) => string;
  className?: string;
}> = ({ images, channel, resolveUrl, className }) => {
  const t = useT();
  const [loadedDimensions, setLoadedDimensions] = useState<
    Record<string, MediaDimensions>
  >({});
  const items = images.map((image) => {
    const src = resolveUrl(image.path);
    const designDimensions = image.designFormat
      ? { width: image.designFormat.width, height: image.designFormat.height }
      : undefined;
    const dimensions = designDimensions
      ? designDimensions
      : hasValidMediaDimensions(image as MediaDimensions)
        ? getValidMediaDimensions(image as MediaDimensions)
        : loadedDimensions[src] || {};

    return { image, src, dimensions, isDesignFormat: !!designDimensions };
  });
  const updateDimensions = (
    src: string,
    width: number,
    height: number
  ) => {
    if (!hasValidMediaDimensions({ width, height })) return;

    setLoadedDimensions((current) => {
      if (
        current[src]?.width === width &&
        current[src]?.height === height
      ) {
        return current;
      }

      return { ...current, [src]: { width, height } };
    });
  };
  const hasPortraitCrop = items.some(({ dimensions, isDesignFormat }) =>
    !isDesignFormat && isFeedMediaCroppedToPortrait(dimensions)
  );

  return (
    <div className={className}>
      <div
        className={clsx(
          'mx-[-15px] overflow-hidden',
          items.length > 1 ? 'grid grid-cols-2 gap-[2px]' : 'flex'
        )}
      >
        {items.map(({ image, src, dimensions, isDesignFormat }, index) => (
          <a
            key={`${image.id}:${image.path}:${index}`}
            className="block w-full min-w-0 overflow-hidden self-start"
            style={{
              aspectRatio: isDesignFormat
                ? `${dimensions.width}/${dimensions.height}`
                : getFeedMediaRatio(dimensions),
            }}
            href={src}
            target="_blank"
            rel="noreferrer"
          >
            <VideoOrImage
              autoplay={true}
              isContain={isDesignFormat}
              src={src}
              imageClassName="object-center"
              videoClassName="object-cover object-center"
              onLoad={(event) =>
                updateDimensions(
                  src,
                  event.currentTarget.naturalWidth,
                  event.currentTarget.naturalHeight
                )
              }
              onLoadedMetadata={(event) =>
                updateDimensions(
                  src,
                  event.currentTarget.videoWidth,
                  event.currentTarget.videoHeight
                )
              }
            />
          </a>
        ))}
      </div>
      {hasPortraitCrop && (
        <div className="mt-[4px] text-[12px] font-[400] text-textLinkedin">
          {t(
            'channel_will_crop_image_to_4_5',
            '{{channel}} will crop this image to 4:5',
            { channel }
          )}
        </div>
      )}
    </div>
  );
};
