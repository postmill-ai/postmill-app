'use client';

import React, { FC, useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@postmill-ai/react/form/button';
import { useMediaDirectory } from '@postmill-ai/react/helpers/use.media.directory';
import { VideoFrame } from '@postmill-ai/react/helpers/video.frame';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { MediaComponentInner } from '@postmill-ai/frontend/components/launches/helpers/media.settings.component';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { useMediaPicker } from '@postmill-ai/frontend/components/media-tools/use-media-picker';
import { MediaSelectorItem } from '@postmill-ai/frontend/components/media-tools/media-selector-modal';
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseCircleIcon,
} from '@postmill-ai/frontend/components/ui/icons';
import {
  ComposerMediaItem,
  composerMediaType,
  normalizeComposerMedia,
} from './composer-media';

const mediaFileName = (path: string) => {
  const name = path.split(/[?#]/)[0].split('/').pop() || path;
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
};

const greatestCommonDivisor = (a: number, b: number): number =>
  b === 0 ? a : greatestCommonDivisor(b, a % b);

const aspectRatio = (width: number, height: number) => {
  const divisor = greatestCommonDivisor(width, height);
  return `${width / divisor}:${height / divisor}`;
};

export const ComposerMediaViewer: FC<{
  items: ComposerMediaItem[];
  initialIndex: number;
  onChange: (
    update: (items: ComposerMediaItem[]) => ComposerMediaItem[]
  ) => void;
  onRemove: (index: number) => void;
  onOpenDesigner: (
    media: ComposerMediaItem,
    initialTool?: 'crop'
  ) => void;
  close: () => void;
}> = ({
  items: initialItems,
  initialIndex,
  onChange,
  onRemove,
  onOpenDesigner,
  close,
}) => {
  const t = useT();
  const modals = useModals();
  const mediaDirectory = useMediaDirectory();
  const [items, setItems] = useState(initialItems);
  const viewerRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const [currentIndex, setCurrentIndex] = useState(initialIndex);
  const [dimensions, setDimensions] = useState<{
    src: string;
    width: number;
    height: number;
  } | null>(null);
  const current = items[currentIndex];
  const photoOnly = items.every(
    (item) => composerMediaType(item.path) === 'image'
  );
  const src = mediaDirectory.set(current.path);
  const fileName = mediaFileName(current.path);
  const isVideo = composerMediaType(current.path) === 'video';
  const isAudio = composerMediaType(current.path) === 'audio';
  const isImage = !isVideo && !isAudio;
  const currentDimensions = dimensions?.src === src ? dimensions : null;

  const commit = useCallback(
    (update: (items: ComposerMediaItem[]) => ComposerMediaItem[]) => {
      setItems(update);
      onChange(update);
    },
    [onChange]
  );

  const openSettings = useCallback(
    (focusAlt: boolean) => {
      modals.openModal({
        title: t('media_settings', 'Media Settings'),
        children: (closeSettings) => (
          <MediaComponentInner
            media={current as any}
            onClose={closeSettings}
            onSelect={(selectedValue: any) => {
              commit(
                (items) => items.map((item, index) =>
                  index === currentIndex
                    ? normalizeComposerMedia({
                        ...item,
                        ...selectedValue,
                        id: item.id,
                        path: selectedValue.path || item.path,
                      })
                    : item
                )
              );
            }}
          />
        ),
      });
      if (focusAlt) {
        window.setTimeout(() => {
          document.querySelector<HTMLInputElement>('#media-alt-text')?.focus();
        }, 0);
      }
    },
    [commit, current, currentIndex, modals, t]
  );

  const replacementPicker = useMediaPicker({
    title: t('replace_media', 'Replace media'),
    kinds: [isVideo ? 'video' : isAudio ? 'audio' : 'image'],
    requireFile: true,
    onSelect: (item: MediaSelectorItem) => {
      if (!item.fileId) return;
      commit(
        (items) => items.map((existing, index) =>
          index === currentIndex
            ? normalizeComposerMedia({
                id: item.fileId!,
                path: item.url,
                thumbnail: item.thumbnail,
              })
            : existing
        )
      );
    },
  });

  const selectMedia = useCallback(
    (index: number) => {
      setCurrentIndex(Math.max(0, Math.min(index, items.length - 1)));
    },
    [items.length]
  );

  useEffect(() => {
    const image = imageRef.current;
    if (!image || !isImage) return;
    const updateDimensions = () => {
      setDimensions({
        src,
        width: image.naturalWidth,
        height: image.naturalHeight,
      });
    };
    image.addEventListener('load', updateDimensions);
    if (image.complete && image.naturalWidth) updateDimensions();
    return () => image.removeEventListener('load', updateDimensions);
  }, [isImage, src]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const scope =
        viewerRef.current?.closest('[role="dialog"]') ?? viewerRef.current;
      if (!scope) return;
      const targetIsBody =
        !target ||
        target === document.body ||
        target === document.documentElement;
      if (!targetIsBody && !scope.contains(target)) return;
      const active = document.activeElement as HTMLElement | null;
      if (active && active !== document.body && !scope.contains(active)) return;
      const control = targetIsBody ? active : target;
      if (
        control &&
        (['INPUT', 'TEXTAREA', 'SELECT', 'VIDEO', 'AUDIO'].includes(
          control.tagName
        ) ||
          control.isContentEditable)
      ) {
        return;
      }
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        selectMedia(currentIndex - 1);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        selectMedia(currentIndex + 1);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [currentIndex, selectMedia]);

  return (
    <div
      ref={viewerRef}
      className="flex min-h-full w-full flex-col bg-black/95 text-white"
      data-composer-media-viewer
    >
      <div className="flex items-start justify-between gap-[16px] border-b border-white/15 px-[20px] py-[16px]">
        <div className="min-w-0">
          <div className="text-[16px] font-[600]">
            {t(
              photoOnly ? 'photo_n_of_n' : 'media_n_of_n',
              photoOnly
                ? 'Photo {{current}} of {{total}}'
                : 'Media {{current}} of {{total}}',
              {
                current: currentIndex + 1,
                total: items.length,
              }
            )}
          </div>
          <div className="mt-[4px] truncate text-[13px] text-white/70" title={fileName}>
            {fileName}
            {currentDimensions &&
              ` · ${currentDimensions.width} x ${currentDimensions.height} (${aspectRatio(currentDimensions.width, currentDimensions.height)})`}
          </div>
        </div>
        <button
          type="button"
          onClick={close}
          aria-label={t('close_media_viewer', 'Close media viewer')}
          className="shrink-0 cursor-pointer rounded-full p-[4px] text-white hover:bg-white/10"
        >
          <CloseCircleIcon />
        </button>
      </div>

      <div className="relative flex min-h-[300px] flex-1 items-center justify-center overflow-hidden p-[40px]">
        {currentIndex > 0 && (
          <button
            type="button"
            onClick={() => selectMedia(currentIndex - 1)}
            aria-label={t(
              photoOnly ? 'previous_photo' : 'previous_media',
              photoOnly ? 'Previous photo' : 'Previous media'
            )}
            className="absolute inset-s-[16px] top-1/2 z-10 flex h-[40px] w-[40px] -translate-y-1/2 cursor-pointer items-center justify-center rounded-full bg-black/70 text-white hover:bg-white/20"
          >
            <ChevronLeftIcon size={24} />
          </button>
        )}
        {isVideo ? (
          // eslint-disable-next-line jsx-a11y/media-has-caption -- User media does not provide caption tracks.
          <video
            key={current.id}
            src={src}
            poster={current.thumbnail ? mediaDirectory.set(current.thumbnail) : undefined}
            controls
            className="max-h-[65vh] max-w-full object-contain"
          />
        ) : isAudio ? (
          // eslint-disable-next-line jsx-a11y/media-has-caption -- User media does not provide caption tracks.
          <audio key={current.id} src={src} controls className="w-full max-w-[600px]" />
        ) : (
          // eslint-disable-next-line @next/next/no-img-element -- Media storage URLs are organization-specific.
          <img
            ref={imageRef}
            key={current.id}
            src={src}
            alt={current.alt || fileName}
            className="max-h-[65vh] max-w-full object-contain"
          />
        )}
        {currentIndex < items.length - 1 && (
          <button
            type="button"
            onClick={() => selectMedia(currentIndex + 1)}
            aria-label={t(
              photoOnly ? 'next_photo' : 'next_media',
              photoOnly ? 'Next photo' : 'Next media'
            )}
            className="absolute inset-e-[16px] top-1/2 z-10 flex h-[40px] w-[40px] -translate-y-1/2 cursor-pointer items-center justify-center rounded-full bg-black/70 text-white hover:bg-white/20"
          >
            <ChevronRightIcon size={24} />
          </button>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-center gap-[8px] border-t border-white/15 px-[20px] py-[12px]">
        <Button secondary onClick={() => onOpenDesigner(current)}>
          {t('edit_in_designer', 'Edit in Designer')}
        </Button>
        <Button secondary data-composer-media-alt onClick={() => openSettings(true)}>
          {t('alt_text', 'Alt text')}
        </Button>
        {isImage && (
          <Button secondary onClick={() => onOpenDesigner(current, 'crop')}>
            {t('crop', 'Crop')}
          </Button>
        )}
        <Button secondary onClick={replacementPicker.open}>
          {t('replace', 'Replace')}
        </Button>
        <Button secondary onClick={() => openSettings(false)}>
          {t('media_settings', 'Media Settings')}
        </Button>
        <Button danger onClick={() => onRemove(currentIndex)}>
          {t('remove', 'Remove')}
        </Button>
      </div>

      <div
        className="flex gap-[8px] overflow-x-auto border-t border-white/15 px-[20px] py-[12px]"
        aria-label={t(
          photoOnly ? 'carousel_photos' : 'carousel_media',
          photoOnly ? 'Carousel photos' : 'Carousel media'
        )}
      >
        {items.map((item, index) => {
          const itemSrc = mediaDirectory.set(item.thumbnail || item.path);
          const itemIsVideo = composerMediaType(item.path) === 'video';
          const itemIsAudio = composerMediaType(item.path) === 'audio';
          return (
            <button
              type="button"
              key={`${item.id}-${index}`}
              onClick={() => selectMedia(index)}
              aria-label={t(
                photoOnly ? 'view_photo_number' : 'view_media_number',
                photoOnly
                  ? 'View photo {{number}}'
                  : 'View media {{number}}',
                { number: index + 1 }
              )}
              aria-current={index === currentIndex ? 'true' : undefined}
              className={`relative h-[56px] w-[56px] shrink-0 cursor-pointer overflow-hidden rounded-[6px] border-2 ${index === currentIndex ? 'border-white' : 'border-transparent opacity-65 hover:opacity-100'}`}
            >
              {itemIsVideo && !item.thumbnail ? (
                <VideoFrame url={mediaDirectory.set(item.path)} />
              ) : itemIsAudio ? (
                <span className="flex h-full w-full items-center justify-center bg-newBgColorInner text-textColor" aria-hidden="true">
                  ♪
                </span>
              ) : (
                // eslint-disable-next-line @next/next/no-img-element -- Media storage URLs are organization-specific.
                <img src={itemSrc} alt="" className="h-full w-full object-cover" />
              )}
              <span className="absolute bottom-[2px] start-[2px] rounded-[3px] bg-black/75 px-[4px] text-[10px] text-white">
                {index + 1}
              </span>
            </button>
          );
        })}
      </div>
      {replacementPicker.element}
    </div>
  );
};
