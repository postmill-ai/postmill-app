'use client';

import { FC, ReactEventHandler, useEffect, useRef, useState } from 'react';
import { clsx } from 'clsx';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

export const VideoWithControls: FC<{
  src: string;
  autoplay: boolean;
  videoClassName?: string;
  controlsClassName?: string;
  suspendPlayback?: boolean;
  onLoadedMetadata?: ReactEventHandler<HTMLVideoElement>;
}> = ({
  src,
  autoplay,
  videoClassName,
  controlsClassName,
  suspendPlayback,
  onLoadedMetadata,
}) => {
  const t = useT();
  const videoRef = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(true);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);

  useEffect(() => {
    if (suspendPlayback) {
      videoRef.current?.pause();
    }
  }, [suspendPlayback]);

  const togglePlayback = async () => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
      try {
        await video.play();
      } catch {
        setPlaying(false);
      }
    } else {
      video.pause();
    }
  };

  const toggleMuted = () => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = !video.muted;
    setMuted(video.muted);
  };

  const updateDuration = () => {
    const video = videoRef.current;
    if (!video) return;
    setDuration(Number.isFinite(video.duration) ? video.duration : 0);
    setCurrentTime(video.currentTime);
  };

  return (
    <div className="relative h-full w-full">
      <video
        ref={videoRef}
        src={src}
        autoPlay={autoplay}
        className={clsx('h-full w-full', videoClassName)}
        muted={muted}
        loop
        playsInline
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onVolumeChange={(event) => setMuted(event.currentTarget.muted)}
        onLoadedMetadata={(event) => {
          updateDuration();
          onLoadedMetadata?.(event);
        }}
        onDurationChange={updateDuration}
        onTimeUpdate={(event) =>
          setCurrentTime(event.currentTarget.currentTime)
        }
      >
        <track kind="captions" label={t('no_captions', 'No captions')} />
      </video>
      <div
        data-media-controls
        className={clsx(
          'absolute inset-x-[6px] z-10 flex items-center gap-[6px] rounded-full bg-black/65 px-[8px] py-[5px] text-white',
          controlsClassName || 'bottom-[6px]',
        )}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <button
          type="button"
          aria-label={playing ? t('pause', 'Pause') : t('play', 'Play')}
          onClick={togglePlayback}
          className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full transition-colors hover:bg-white/20 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-white"
        >
          {playing ? (
            <svg
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="currentColor"
              aria-hidden="true"
            >
              <rect x="6" y="5" width="4" height="14" rx="1" />
              <rect x="14" y="5" width="4" height="14" rx="1" />
            </svg>
          ) : (
            <svg
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="currentColor"
              aria-hidden="true"
            >
              <path d="M8 5v14l11-7z" />
            </svg>
          )}
        </button>
        <button
          type="button"
          aria-label={muted ? t('unmute', 'Unmute') : t('mute', 'Mute')}
          onClick={toggleMuted}
          className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full transition-colors hover:bg-white/20 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-white"
        >
          {muted ? (
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M11 5 6 9H3v6h3l5 4V5Z" />
              <path d="m16 9 5 6m0-6-5 6" />
            </svg>
          ) : (
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M11 5 6 9H3v6h3l5 4V5Z" />
              <path d="M15 9a4 4 0 0 1 0 6m3-9a8 8 0 0 1 0 12" />
            </svg>
          )}
        </button>
        <input
          type="range"
          aria-label={t('video_progress', 'Video progress')}
          min={0}
          max={duration}
          step={0.1}
          value={Math.min(currentTime, duration)}
          disabled={!duration}
          onChange={(event) => {
            const video = videoRef.current;
            if (!video || !duration) return;
            const nextTime = Number(event.target.value);
            video.currentTime = nextTime;
            setCurrentTime(nextTime);
          }}
          className="h-[16px] min-w-0 flex-1 cursor-pointer accent-btnPrimary disabled:cursor-default disabled:opacity-50"
        />
      </div>
    </div>
  );
};
