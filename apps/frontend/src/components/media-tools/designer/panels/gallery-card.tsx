'use client';

import React, { FC, useEffect, useRef, useState } from 'react';
import { Button } from '@postmill-ai/react/form/button';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { EyeIcon } from '@postmill-ai/frontend/components/ui/icons';

export const GalleryPreviewFallback: FC<{ className?: string }> = ({ className = '' }) => {
  const t = useT();
  return (
    <div className={`flex h-full w-full flex-col items-center justify-center gap-[6px] bg-studioBorder/10 text-[11px] text-newTableText ${className}`}>
      <span aria-hidden="true" className="text-[22px] text-newTextColor/35">▣</span>
      <span>{t('gallery_no_preview', 'No preview available')}</span>
    </div>
  );
};

export const GalleryCardActions: FC<{
  primaryLabel: string;
  primaryAriaLabel: string;
  onPrimary: () => void;
  onPreview?: () => void;
  previewAriaLabel?: string;
  onMore?: (event: React.MouseEvent<HTMLButtonElement>) => void;
  moreAriaLabel?: string;
}> = ({ primaryLabel, primaryAriaLabel, onPrimary, onPreview, previewAriaLabel, onMore, moreAriaLabel }) => {
  const t = useT();
  return (
    <div className="absolute inset-x-0 bottom-0 flex h-[32px] items-center justify-center gap-[4px] border-t border-studioBorder/60 bg-newBgColorInner/95 px-[4px] opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100">
      <Button
        size="compact"
        aria-label={primaryAriaLabel}
        onClick={onPrimary}
      >
        {primaryLabel}
      </Button>
      {onPreview && (
        <Button
          secondary
          size="compact-icon"
          aria-label={previewAriaLabel}
          data-tooltip-id="tooltip"
          data-tooltip-content={t('preview', 'Preview')}
          onClick={onPreview}
          className="w-[30px]"
        >
          <EyeIcon size={15} aria-hidden="true" />
        </Button>
      )}
      {onMore && (
        <Button
          secondary
          size="compact-icon"
          aria-label={moreAriaLabel}
          aria-haspopup="menu"
          onClick={onMore}
          className="w-[30px]"
        >
          <span aria-hidden="true" className="text-[16px] leading-none">⋯</span>
        </Button>
      )}
    </div>
  );
};

export const GalleryCardTitle: FC<{ name: string }> = ({ name }) => {
  const ref = useRef<HTMLDivElement>(null);
  const [truncated, setTruncated] = useState(false);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    let active = true;
    const checkTruncation = () => {
      if (!active) return;
      setTruncated(
        element.scrollHeight > element.clientHeight + 1 ||
        element.scrollWidth > element.clientWidth + 1,
      );
    };

    checkTruncation();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(checkTruncation);
    observer?.observe(element);
    void document.fonts?.ready.then(checkTruncation);

    return () => {
      active = false;
      observer?.disconnect();
    };
  }, [name]);

  return (
    <div
      ref={ref}
      className="line-clamp-2 break-words text-[11px] font-[500] leading-[1.35] text-textColor"
      title={truncated ? name : undefined}
      data-tooltip-id={truncated ? 'tooltip' : undefined}
      data-tooltip-content={truncated ? name : undefined}
    >
      {name}
    </div>
  );
};
