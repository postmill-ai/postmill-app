import { FC, ReactEventHandler } from 'react';
import { clsx } from 'clsx';
import { isVideoPath } from '@postmill-ai/helpers/utils/video.extensions';
export const VideoOrImage: FC<{
  src: string;
  autoplay: boolean;
  isContain?: boolean;
  imageClassName?: string;
  videoClassName?: string;
  onLoad?: ReactEventHandler<HTMLImageElement>;
  onLoadedMetadata?: ReactEventHandler<HTMLVideoElement>;
}> = (props) => {
  const {
    src,
    autoplay,
    isContain,
    imageClassName,
    videoClassName,
    onLoad,
    onLoadedMetadata,
  } = props;
  if (isVideoPath(src)) {
    return (
      <video
        src={src}
        autoPlay={autoplay}
        className={clsx('w-full h-full', videoClassName)}
        muted={true}
        loop={true}
        onLoadedMetadata={onLoadedMetadata}
      />
    );
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element -- shared wrapper for arbitrary media URLs
    <img
      className={clsx(
        isContain ? 'object-contain' : 'object-cover',
        'w-full h-full',
        imageClassName
      )}
      src={src}
      alt="Media preview"
      onLoad={onLoad}
    />
  );
};
