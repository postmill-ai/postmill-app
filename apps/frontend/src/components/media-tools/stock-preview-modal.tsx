'use client';

import React, { FC, useCallback, useState } from 'react';
import useSWR from 'swr';
import { useRouter } from 'next/navigation';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import {
  StockPhotoItem,
  StockVideoItem,
  StockVectorItem,
  StockStickerItem,
  StockIconItem,
} from './stock.types';
import { SaveToFilesModal } from './save-to-files-modal';
import { openInDesigner } from '@postmill-ai/frontend/components/media-tools/open-in-designer';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { rasterizeSvgUrlToPngBlob } from './media-svg';
import { useImportStockMedia } from './media-import';
import type { MediaSelectorItem } from './media-selector-modal';
import {
  CONTENT_PACK_LABELS,
  CONTENT_PACK_SOURCES,
  isContentPackSource,
} from './content-pack-sources';

interface StockPreviewModalProps {
  item: StockPhotoItem | StockVideoItem | StockVectorItem | StockStickerItem | StockIconItem;
  type: 'photo' | 'video' | 'vector' | 'sticker' | 'icon';
  /** Hide import actions for read-only roles; the preview itself stays open. */
  canImport?: boolean;
}

export const StockPreviewModal: FC<StockPreviewModalProps> = ({
  item: initialItem,
  type,
  canImport = true,
}) => {
  const t = useT();
  const fetch = useFetch();
  const toaster = useToaster();
  const modal = useModals();
  const router = useRouter();
  const importStockMedia = useImportStockMedia();
  const [item, setItem] = useState(initialItem);
  const [posting, setPosting] = useState(false);
  const [opening, setOpening] = useState(false);

  // "Open in Designer" navigates to the full /media/designer page.
  // Images land on the static canvas (with attribution + sizing metadata);
  // video lands on the timeline.
  const handleOpenInDesigner = useCallback(async () => {
    if (opening) return;
    let artifactUrl = item.url;
    let fileId: string | undefined;
    const isContentPack = isContentPackSource(item.source);

    // Content packs only expose preview URLs from search. Mint the licensed
    // download first so the Designer never composes/exports the preview.
    if (isContentPack) {
      setOpening(true);
      try {
        const selection: MediaSelectorItem = {
          source: 'stock',
          url: item.url,
          width: item.width,
          height: item.height,
          thumbnail: item.thumbUrl,
          type: type === 'video' ? 'video' : 'image',
          name: item.description || `${item.source}-${item.id}`,
          stockSource: item.source,
          id: item.id,
          stockType: type,
          attribution: item.attribution,
          downloadLocation:
            'downloadLocation' in item ? item.downloadLocation : undefined,
        };
        const imported = await importStockMedia(selection);
        artifactUrl = imported.url;
        fileId = imported.fileId;
      } catch (error) {
        toaster.show(
          (error as Error).message || t('could_not_save_item', 'Could not save this item'),
          'warning'
        );
        return;
      } finally {
        setOpening(false);
      }
    }

    const operation = type === 'video' ? 'video' : 'image';
    modal.closeAll();
    openInDesigner(
      {
        operation,
        artifactUrl,
        fileId,
        source: item.source,
        author: item.author,
        authorUrl: item.authorUrl,
        // The licensed file already carries attribution; only free providers
        // forward their download-tracking location.
        downloadLocation:
          !isContentPack && type === 'photo'
            ? (item as StockPhotoItem).downloadLocation || undefined
            : undefined,
        thumbUrl: type === 'video' ? (item as StockVideoItem).thumbUrl : item.thumbUrl,
        width: item.width,
        height: item.height,
        naturalWidth: item.width,
        naturalHeight: item.height,
      },
      router.push
    );
  }, [router, modal, item, type, opening, importStockMedia, toaster, t]);

  // Related lookups hit Unsplash (photos) / Pexels (videos) upstream with the item id —
  // content-pack ids (vecteezy, envato, …) are meaningless there, so only real stock
  // provider items get a related fetch.
  const relatedKey =
    type === 'photo' && item.source === 'unsplash'
      ? `stock-photos-${(item as StockPhotoItem).id}-related`
      : type === 'video' && item.source === 'pexels'
      ? `stock-videos-${(item as StockVideoItem).id}-related`
      : null;

  const { data: related } = useSWR(
    relatedKey,
    async () => {
      const endpoint =
        type === 'photo'
          ? `/media/stock/photos/${(item as StockPhotoItem).id}/related`
          : `/media/stock/videos/${(item as StockVideoItem).id}/related`;
      const res = await fetch(endpoint);
      if (!res.ok) return [];
      return res.json();
    }
  );

  const handleSaveToFiles = useCallback(() => {
    if (!canImport) return;
    let name: string;
    const source = item.source;
    let downloadLocation: string | undefined;
    const isContentPack = CONTENT_PACK_SOURCES.has(source);
    // Free SVG sources are rasterized in the browser (`/files/import` rejects SVG).
    // Premium content packs must go through `/files/import` so the server mints and
    // stores the licensed asset — rasterizing would save the low-res preview instead.
    // The server renders a licensed SVG download to PNG, so SVG never 415s there.
    const rasterize =
      !isContentPack &&
      (type === 'icon' || (type === 'vector' && /\.svg(?:$|[?#])/i.test(item.url)));

    switch (type) {
      case 'photo':
        name = `${source}-${item.id}.jpg`;
        downloadLocation = (item as StockPhotoItem).downloadLocation || undefined;
        break;
      case 'video':
        name = `${source}-${item.id}.mp4`;
        break;
      case 'vector':
        name = `${source}-${item.id}.${rasterize ? 'png' : 'jpg'}`;
        break;
      case 'sticker':
        name = `${source}-${item.id}.gif`;
        break;
      case 'icon': {
        // Saved as PNG: rasterized locally for free sets, or minted as a licensed PNG
        // server-side for content packs — SVG is rejected by /files/import.
        const icon = item as StockIconItem;
        name = `${source}-${icon.prefix}-${icon.iconName}.png`;
        break;
      }
      default:
        name = `stock-${item.id}`;
    }

    // Premium content packs mint a licensed download URL from the item id.
    if (isContentPack) {
      downloadLocation = item.id;
    }

    modal.closeAll();
    modal.openModal({
      title: '',
      closeOnClickOutside: true,
      closeOnEscape: true,
      withCloseButton: true,
      classNames: { modal: 'w-[100%] max-w-[min(600px,calc(100vw-24px))] text-textColor' },
      children: (
        <SaveToFilesModal
          url={item.url}
          name={name}
          source={source}
          type={type}
          downloadLocation={downloadLocation}
          attribution={item.attribution}
          uploadBlob={rasterize ? () => rasterizeSvgUrlToPngBlob(item.url, type === 'vector' ? 2048 : 512) : undefined}
        />
      ),
      size: 'lg',
    });
  }, [modal, item, type, canImport]);

  // Stickers' real home is a post, not the Designer (which flattens the
  // animation to frame 1). Save the original animated file, then open the
  // composer with it pre-attached — animation survives all the way to publish.
  const handleSaveAndPost = useCallback(async () => {
    if (posting || !canImport) return;
    setPosting(true);
    try {
      const name = `${item.source}-${item.id}.gif`;
      const isContentPack = isContentPackSource(item.source);
      const res = await fetch('/files/import', {
        method: 'POST',
        body: JSON.stringify({
          url: item.url,
          name,
          source: item.source,
          type,
          attribution: item.attribution,
          // Premium content packs must be minted by id — importing `item.url`
          // would store the low-res preview instead of the licensed asset.
          downloadLocation: isContentPack ? item.id : undefined,
        }),
      });
      if (!res.ok) {
        const msg = await res.text().catch(() => '');
        toaster.show(msg || t('could_not_save_item', 'Could not save this item'), 'warning');
        return;
      }
      const savedFile = await res.json();
      const integrationsRes = await fetch('/integrations');
      const integrations = integrationsRes.ok ? await integrationsRes.json() : [];
      const { Composer } = await import(
        '@postmill-ai/frontend/components/composer/composer'
      );
      modal.closeAll();
      modal.openModal({
        fullScreen: true,
        removeLayout: true,
        children: (
          <Composer
            integrations={integrations}
            allIntegrations={integrations}
            onlyValues={[
              { content: '', id: 'new', image: [{ id: savedFile.id, path: savedFile.path }] },
            ]}
            mutate={() => {}}
            reopenModal={() => {}}
          />
        ),
      });
    } catch {
      toaster.show(t('could_not_save_item', 'Could not save this item'), 'warning');
    } finally {
      setPosting(false);
    }
  }, [posting, canImport, fetch, modal, toaster, item, type, t]);

  const renderPreview = () => {
    if (type === 'video') {
      return (
        <video
          src={(item as StockVideoItem).url}
          poster={(item as StockVideoItem).thumbUrl}
          controls
          className="w-full rounded-[8px] max-h-[60vh]"
          aria-label={t('stock_video_preview_aria', 'Stock video preview')}
        >
          <track kind="captions" srcLang="en" label="English" />
        </video>
      );
    }
    if (type === 'icon') {
      // Monochrome currentColor SVG — paint it as a theme-coloured mask so it's
      // visible in dark mode (an <img> would render it black).
      return (
        <div className="w-full rounded-[8px] flex items-center justify-center p-[48px] bg-newBgColorInner">
          <span
            role="img"
            aria-label={item.description || ''}
            className="w-[160px] h-[160px] bg-textColor"
            style={{
              maskImage: `url("${item.url}")`,
              WebkitMaskImage: `url("${item.url}")`,
              maskRepeat: 'no-repeat',
              WebkitMaskRepeat: 'no-repeat',
              maskPosition: 'center',
              WebkitMaskPosition: 'center',
              maskSize: 'contain',
              WebkitMaskSize: 'contain',
            }}
          />
        </div>
      );
    }
    return (
      // eslint-disable-next-line @next/next/no-img-element -- external stock preview
      <img
        src={item.url}
        alt={item.description || ''}
        className="w-full rounded-[8px] max-h-[60vh] object-contain"
      />
    );
  };

  const sourceBadgeLabel =
    {
      unsplash: 'Unsplash',
      pexels: 'Pexels',
      pixabay: 'Pixabay',
      giphy: 'GIPHY',
      iconify: 'Iconify',
      ...CONTENT_PACK_LABELS,
    }[item.source] || item.source;

  const renderAttributionLine = () => {
    if (type === 'icon') {
      const icon = item as StockIconItem;
      const requiresAttribution = /cc-by/i.test(icon.license);
      return (
        <div className="text-[12px] text-newTextColor/60">
          {icon.prefix} · {t('license_label', 'License:')} {icon.license}
          {requiresAttribution && (
            <>
              {' · '}
              {t('attribution_required', 'Attribution required')}
            </>
          )}
        </div>
      );
    }

    if (item.source === 'pixabay') {
      return (
        <div className="text-[12px] text-newTextColor/60">
          {t('powered_by', 'Powered by')}{' '}
          <a
            href="https://pixabay.com"
            target="_blank"
            rel="noopener noreferrer"
            className="text-btnPrimaryAccent hover:underline"
          >
            Pixabay
          </a>
        </div>
      );
    }

    if (item.source === 'giphy') {
      return <div className="text-[12px] text-newTextColor/60">{t('powered_by_giphy', 'Powered by GIPHY')}</div>;
    }

    if (CONTENT_PACK_SOURCES.has(item.source)) {
      return (
        <div className="text-[12px] text-newTextColor/60">
          {CONTENT_PACK_LABELS[item.source] || item.source} (BYOK) ·{' '}
          {item.license || t('premium_content_pack', 'Premium content pack')}
        </div>
      );
    }

    return null;
  };

  return (
    <div className="flex flex-col gap-[20px] max-w-4xl">
      <div className="flex gap-[20px]">
        <div className="flex-1 min-w-0">{renderPreview()}</div>
        <div className="w-[240px] shrink-0 flex flex-col gap-[12px]">
          <div className="text-[12px] text-newTextColor/60 uppercase tracking-wider font-[600]">
            {type === 'photo'
              ? t('photo', 'Photo')
              : type === 'video'
              ? t('provider_chip_video', 'Video')
              : type === 'vector'
              ? t('vector', 'Vector')
              : type === 'sticker'
              ? t('sticker', 'Sticker')
              : t('icon', 'Icon')}
          </div>
          <div className="text-[13px] text-textColor">
            {item.width} × {item.height}
          </div>
          <div className="text-[13px] text-textColor">
            {t('by', 'by')}{' '}
            <a
              href={item.authorUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="text-btnPrimaryAccent hover:underline"
            >
              {item.author}
            </a>
          </div>
          <div className="flex gap-[8px] items-center">
            <span className="px-[8px] py-[2px] rounded-[4px] bg-[#2B5CD3]/20 text-[11px] text-btnPrimaryAccent font-[500]">
              {sourceBadgeLabel}
            </span>
          </div>
          {renderAttributionLine()}
          <div className="text-[12px] text-newTextColor/60">{item.description}</div>
          {type === 'sticker' && canImport && (
            <button
              onClick={handleSaveAndPost}
              disabled={posting}
              className="px-[16px] py-[10px] rounded-[8px] bg-green-600 text-white text-[13px] font-[500] hover:bg-green-700 disabled:opacity-50 transition-all flex items-center gap-[6px]"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M22 2L11 13" /><path d="M22 2l-7 20-4-9-9-4 20-7z" />
              </svg>
              {posting ? t('saving_ellipsis', 'Saving…') : t('save_and_post', 'Save & Post')}
            </button>
          )}
          {type !== 'sticker' && canImport && (
            <button
              onClick={handleOpenInDesigner}
              disabled={opening}
              className="px-[16px] py-[10px] rounded-[8px] bg-green-600 text-white text-[13px] font-[500] hover:bg-green-700 disabled:opacity-50 transition-all flex items-center gap-[6px]"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 20h9" /><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
              </svg>
              {opening
                ? t('opening_ellipsis', 'Opening…')
                : t('open_in_designer', 'Open in Designer')}
            </button>
          )}
          {canImport && (
            <button
              onClick={handleSaveToFiles}
              className="px-[16px] py-[10px] rounded-[8px] bg-[#2B5CD3] text-white text-[13px] font-[500] hover:bg-[#2B5CD3]/80 transition-all flex items-center gap-[6px]"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z" />
              </svg>
              {t('save_to_files', 'Save to Files')}
            </button>
          )}
        </div>
      </div>

      {related && related.length > 0 && (
        <div>
          <div className="text-[14px] font-[600] text-textColor mb-[12px]">{t('related', 'Related')}</div>
          <div className="flex gap-[10px] overflow-x-auto pb-[8px]">
            {related.slice(0, 8).map((rel: any) => (
              <button
                key={rel.id}
                type="button"
                onClick={() => setItem(rel)}
                className="w-[120px] shrink-0 cursor-pointer rounded-[6px] overflow-hidden border border-newBorder hover:border-[#2B5CD3] transition-all"
              >
                <div className="aspect-square">
                  {/* eslint-disable-next-line @next/next/no-img-element -- external stock thumbnail */}
                  <img
                    src={rel.thumbUrl}
                    alt={rel.description || ''}
                    className="w-full h-full object-cover"
                    loading="lazy"
                  />
                </div>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
