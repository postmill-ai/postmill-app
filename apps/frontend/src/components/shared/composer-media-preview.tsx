'use client';

import { CSSProperties, FC, ReactEventHandler, useState } from 'react';
import { clsx } from 'clsx';
import { isVideoPath } from '@postmill-ai/helpers/utils/video.extensions';
import { VideoOrImage } from '@postmill-ai/react/helpers/video.or.image';
import { useMediaDirectory } from '@postmill-ai/react/helpers/use.media.directory';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { FilePreviewModal } from '@postmill-ai/frontend/components/files/file-preview-modal';
import type { FileItem } from '@postmill-ai/frontend/components/files/file-manager';

export const ComposerMediaPreview: FC<{
  media: { id: string; path: string };
  className?: string;
  controlsClassName?: string;
  href?: string;
  style?: CSSProperties;
  isContain?: boolean;
  imageClassName?: string;
  videoClassName?: string;
  onLoad?: ReactEventHandler<HTMLImageElement>;
  onLoadedMetadata?: ReactEventHandler<HTMLVideoElement>;
}> = ({
  media,
  className,
  controlsClassName,
  href,
  style,
  isContain,
  imageClassName,
  videoClassName,
  onLoad,
  onLoadedMetadata,
}) => {
  const mediaDirectory = useMediaDirectory();
  const modals = useModals();
  const t = useT();
  const previewLabel = t('media_preview', 'Media preview');
  const [previewOpen, setPreviewOpen] = useState(false);

  const openPreview = () => {
    setPreviewOpen(true);
    const name =
      media.path.split(/[?#]/, 1)[0].split('/').pop() || previewLabel;
    const file: FileItem = {
      id: media.id,
      name,
      originalName: name,
      path: media.path,
      thumbnail: null,
      alt: null,
      thumbnailTimestamp: null,
      fileSize: 0,
      type: isVideoPath(media.path) ? 'video' : 'image',
      tags: null,
      description: null,
      folderId: null,
      createdAt: '',
      metadata: null,
    };

    modals.openModal({
      title: '',
      ariaLabel: previewLabel,
      closeOnClickOutside: true,
      closeOnEscape: true,
      withCloseButton: true,
      onClose: () => setPreviewOpen(false),
      size: 'min(760px, calc(100vw - 24px))',
      height: 'auto',
      classNames: { modal: 'w-[100%] max-w-[820px] text-textColor' },
      children: <FilePreviewModal file={file} mediaOnly />,
    });
  };

  const mediaElement = (
    <VideoOrImage
      key={media.path}
      autoplay
      showControls
      controlsClassName={controlsClassName}
      isContain={isContain}
      imageClassName={imageClassName}
      videoClassName={videoClassName}
      suspendPlayback={previewOpen}
      onLoad={onLoad}
      onLoadedMetadata={onLoadedMetadata}
      src={mediaDirectory.set(media.path)}
    />
  );

  const openLabel = t('open_media_preview', 'Open media preview');

  return (
    <div
      className={clsx(
        'relative min-w-0',
        href ? 'block' : 'h-full flex-1',
        className,
      )}
      style={style}
      data-testid="composer-media-preview"
    >
      {mediaElement}
      {href ? (
        // The click target sits above the media but below the video control bar
        // (z-10), so play/mute/scrub never activate the link and the controls
        // stay outside the anchor instead of being nested interactive content.
        <a
          href={href}
          aria-label={openLabel}
          onClick={(event) => {
            event.preventDefault();
            openPreview();
          }}
          onAuxClick={(event) => event.preventDefault()}
          className="absolute inset-0 z-[1] cursor-pointer rounded-[inherit] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-btnPrimary"
        />
      ) : (
        <button
          type="button"
          aria-label={openLabel}
          onClick={openPreview}
          className="absolute inset-0 h-full w-full cursor-pointer bg-transparent focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-btnPrimary"
        />
      )}
    </div>
  );
};
