import { FC } from 'react';
import { clsx } from 'clsx';
import { isVideoPath } from '@postmill-ai/helpers/utils/video.extensions';
import { VideoWithControls } from './video.with.controls';
export const VideoOrImage: FC<{
  src: string;
  autoplay: boolean;
  isContain?: boolean;
  imageClassName?: string;
  videoClassName?: string;
  showControls?: boolean;
  controlsClassName?: string;
  suspendPlayback?: boolean;
}> = (props) => {
  const {
    src,
    autoplay,
    isContain,
    imageClassName,
    videoClassName,
    showControls,
    controlsClassName,
    suspendPlayback,
  } = props;
  if (isVideoPath(src)) {
    if (showControls) {
      return (
        <VideoWithControls
          src={src}
          autoplay={autoplay}
          videoClassName={videoClassName}
          controlsClassName={controlsClassName}
          suspendPlayback={suspendPlayback}
        />
      );
    }
    return (
      <video
        src={src}
        autoPlay={autoplay}
        className={clsx('w-full h-full', videoClassName)}
        muted={true}
        loop={true}
      />
    );
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element -- shared wrapper for arbitrary media URLs
    <img
      className={clsx(
        isContain ? 'object-contain' : 'object-cover',
        'w-full h-full',
        imageClassName,
      )}
      src={src}
      alt="Media preview"
    />
  );
};
