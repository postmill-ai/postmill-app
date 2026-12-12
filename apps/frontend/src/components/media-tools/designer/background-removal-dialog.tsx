'use client';

import React, { FC, useEffect, useState } from 'react';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { Button } from '@postmill-ai/react/form/button';
import { Slider as Toggle } from '@postmill-ai/react/form/slider';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import type { Brand } from '@postmill-ai/frontend/components/settings/brand/use-brands';
import type { BackgroundRemovalAsset, BackgroundRemovalFit } from './background-removal';
import { ColorSwatch, SegmentedControl, Slider } from './controls';
import { probeImageNaturalSize, useLoadedImage } from './elements';
import { useBrandKit } from './brand-kit-context';
import { DEFAULT_STICKER_SETTINGS, type StickerSettings, type StickerShape } from './sticker-preset';
import { StickerPreview } from './sticker-preview';

export const BackgroundRemovalDialog: FC<{
  originalUrl: string;
  asset: BackgroundRemovalAsset;
  onApply: (fit: BackgroundRemovalFit, sticker?: StickerSettings) => void | Promise<void>;
  onSaveSticker?: (settings: StickerSettings, brand: Brand) => void | Promise<void>;
  onCancel: () => void;
}> = ({ originalUrl, asset, onApply, onSaveSticker, onCancel }) => {
  const t = useT();
  const toaster = useToaster();
  const permissions = usePermissions();
  const { activeBrand, refreshBrands } = useBrandKit();
  const loadedOriginal = useLoadedImage(originalUrl);
  // The canvas loader caches the proxy blob for a TIFF under the original URL;
  // render that resolved source instead of the raw file the browser cannot draw.
  const originalPreviewSrc = loadedOriginal?.src || originalUrl;
  const [mode, setMode] = useState<'review' | 'sticker'>('review');
  const [fit, setFit] = useState<BackgroundRemovalFit>('manual');
  const [settings, setSettings] = useState<StickerSettings>(DEFAULT_STICKER_SETTINGS);
  const [resolvedAsset, setResolvedAsset] = useState(asset);
  const [preparing, setPreparing] = useState(false);
  const [busy, setBusy] = useState<'apply' | 'add' | 'save' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const canManage = !permissions.isResolved || permissions.hasPermission('brands', 'update');
  const hasNaturalSize = !!resolvedAsset.naturalWidth && !!resolvedAsset.naturalHeight;
  const options: { value: BackgroundRemovalFit; label: string; description: string }[] = [
    {
      value: 'frame',
      label: t('designer_bg_fit_frame', 'Preserve frame'),
      description: t('designer_bg_fit_frame_hint', 'Keep the current position and dimensions; fit the whole result inside them.'),
    },
    {
      value: 'canvas',
      label: t('designer_bg_fit_canvas', 'Fit to canvas'),
      description: t('designer_bg_fit_canvas_hint', 'Center and scale the result to fit within the canvas without cropping.'),
    },
    {
      value: 'manual',
      label: t('designer_bg_fit_manual', 'Keep manual geometry'),
      description: t('designer_bg_fit_manual_hint', 'Keep the current frame and fitting mode so you can adjust it yourself.'),
    },
  ];

  useEffect(() => {
    if (mode !== 'sticker' || hasNaturalSize) return;
    let current = true;
    void probeImageNaturalSize(asset.url).then((natural) => {
      if (!current) return;
      if (natural) setResolvedAsset((currentAsset) => ({ ...currentAsset, ...natural }));
      else setError(t('designer_sticker_dimensions_failed', 'Could not determine the cutout dimensions.'));
    }).catch(() => {
      if (current) setError(t('designer_sticker_dimensions_failed', 'Could not determine the cutout dimensions.'));
    }).finally(() => {
      if (current) setPreparing(false);
    });
    return () => { current = false; };
  }, [mode, asset.url, hasNaturalSize, t]);

  const apply = async (sticker?: StickerSettings) => {
    if (busy) return;
    setBusy(sticker ? 'add' : 'apply');
    setError(null);
    try {
      await onApply(fit, sticker);
      setBusy(null);
    } catch (cause) {
      setError((cause as Error)?.message || t('background_removal_failed', 'Background removal failed'));
      setBusy(null);
    }
  };

  const openSticker = () => {
    setPreparing(!hasNaturalSize);
    setMode('sticker');
    setError(null);
  };

  const save = async () => {
    if (busy || !activeBrand || !canManage || !hasNaturalSize || !onSaveSticker) return;
    setBusy('save');
    setError(null);
    try {
      await onSaveSticker!(settings, activeBrand);
      await refreshBrands().catch(() => undefined);
      toaster.show(t('designer_sticker_saved', 'Sticker saved to Brand Kit'), 'success');
      onCancel();
    } catch (cause) {
      setError((cause as Error)?.message || t('designer_sticker_save_failed', 'Could not save the sticker.'));
      setBusy(null);
    }
  };

  if (mode === 'sticker') {
    return (
      <div className="flex flex-col gap-4">
        <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1.2fr)_minmax(220px,0.8fr)] gap-4 items-start">
          {hasNaturalSize ? (
            <StickerPreview asset={resolvedAsset} settings={settings} />
          ) : (
            <div className="min-h-[280px] rounded-md border border-studioBorder bg-designerCanvas flex items-center justify-center text-[12px] text-newTextColor/60">
              {preparing ? t('designer_preparing_preview', 'Preparing preview…') : t('designer_sticker_preview_unavailable', 'Preview unavailable')}
            </div>
          )}
          <div className="flex flex-col gap-4">
            <ColorSwatch
              label={t('designer_sticker_outline_color', 'Outline colour')}
              value={settings.color}
              brandColors={activeBrand?.palette || []}
              brandEnforcement={!!activeBrand?.enforcement?.enabled}
              onChange={(color) => setSettings((current) => ({ ...current, color }))}
            />
            <Slider
              label={t('designer_sticker_thickness', 'Thickness')}
              min={0}
              max={64}
              step={1}
              suffix="px"
              value={settings.thickness}
              onChange={(thickness) => setSettings((current) => ({ ...current, thickness }))}
            />
            <div className="flex items-center justify-between gap-3">
              <span className="text-[12px] text-textColor/70">{t('designer_sticker_shadow', 'Shadow')}</span>
              <Toggle
                value={settings.shadow ? 'on' : 'off'}
                fill={true}
                onChange={(value) => setSettings((current) => ({ ...current, shadow: value === 'on' }))}
              />
            </div>
            <div className="flex flex-col gap-2">
              <span className="text-[12px] text-textColor/70">{t('designer_sticker_shape', 'Shape')}</span>
              <SegmentedControl
                value={settings.shape}
                options={([
                  { value: 'cutout', label: t('designer_sticker_follow_cutout', 'Follow cutout') },
                  { value: 'circle', label: t('designer_mask_circle', 'Circle') },
                  { value: 'rounded', label: t('designer_mask_rounded', 'Rounded') },
                ] as { value: StickerShape; label: string }[])}
                onChange={(shape) => setSettings((current) => ({ ...current, shape: shape as StickerShape }))}
              />
            </div>
          </div>
        </div>
        {!activeBrand && (
          <div className="text-[11px] text-newTextColor/60">
            {t('designer_sticker_choose_brand', 'Choose a Brand Kit to save reusable stickers. You can still add this sticker to the design.')}
          </div>
        )}
        {activeBrand && !canManage && (
          <div className="text-[11px] text-newTextColor/60">
            {t('designer_sticker_read_only_brand', 'You need permission to edit this Brand Kit before saving a sticker.')}
          </div>
        )}
        {error && <div role="alert" className="text-[12px] text-dangerText">{error}</div>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button secondary onClick={() => { setMode('review'); setError(null); }} disabled={!!busy} className="px-3 h-[34px] text-[12px] rounded-md">
            {t('cancel', 'Cancel')}
          </Button>
          <Button secondary onClick={save} disabled={!!busy || !activeBrand || !canManage || !hasNaturalSize} className="px-3 h-[34px] text-[12px] rounded-md">
            {busy === 'save' ? t('designer_saving_ellipsis', 'Saving…') : t('designer_save_as_sticker', 'Save as sticker')}
          </Button>
          <Button onClick={() => apply(settings)} disabled={!!busy} className="px-3 h-[34px] text-[12px] rounded-md">
            {busy === 'add' ? t('designer_processing_ellipsis', 'Processing...') : t('designer_add_to_design', 'Add to design')}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {[
          { label: t('designer_before', 'Before'), src: originalPreviewSrc },
          { label: t('designer_after', 'After'), src: asset.url },
        ].map((preview) => (
          <div key={preview.label} className="flex flex-col gap-1.5">
            <div className="text-[12px] font-medium text-textColor/70">{preview.label}</div>
            <div className="h-[240px] rounded-md border border-studioBorder bg-designerCanvas flex items-center justify-center overflow-hidden">
              {/* eslint-disable-next-line @next/next/no-img-element -- generated media preview */}
              <img src={preview.src} alt={preview.label} className="max-w-full max-h-full object-contain" />
            </div>
          </div>
        ))}
      </div>
      <fieldset disabled={!!busy} className="flex flex-col gap-2">
        <legend className="text-[12px] font-medium text-textColor mb-1">
          {t('designer_bg_result_sizing', 'Result sizing')}
        </legend>
        {options.map((option) => (
          <label key={option.value} className="flex items-start gap-2 rounded-md border border-studioBorder p-2.5 cursor-pointer hover:bg-boxHover">
            <input
              type="radio"
              aria-label={option.label}
              name="background-removal-fit"
              value={option.value}
              checked={fit === option.value}
              onChange={() => setFit(option.value)}
              className="mt-1 accent-designerAccent"
            />
            <span>
              <span className="block text-[12px] font-medium text-textColor">{option.label}</span>
              <span className="block text-[11px] text-newTextColor/60">{option.description}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {error && <div role="alert" className="text-[12px] text-dangerText">{error}</div>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button secondary onClick={onCancel} disabled={!!busy} className="px-3 h-[34px] text-[12px] rounded-md">
          {t('cancel', 'Cancel')}
        </Button>
        {onSaveSticker && (
          <Button secondary onClick={openSticker} disabled={!!busy} className="px-3 h-[34px] text-[12px] rounded-md">
            {t('designer_turn_into_sticker', 'Turn into sticker')}
          </Button>
        )}
        <Button onClick={() => apply()} disabled={!!busy} className="px-3 h-[34px] text-[12px] rounded-md">
          {busy === 'apply' ? t('designer_processing_ellipsis', 'Processing...') : t('designer_apply_result', 'Apply result')}
        </Button>
      </div>
    </div>
  );
};
