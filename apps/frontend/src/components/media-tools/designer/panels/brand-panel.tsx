'use client';

import React, { FC, useCallback, useEffect, useMemo, useState } from 'react';
import useSWR from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useUser } from '@postmill-ai/frontend/components/layout/user.context';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import ProviderIcon from '@postmill-ai/frontend/components/shared/provider-icon';
import { useUploadCustomFont, fontServerRenderable, CustomFontEntry } from './use-brand-fonts';
import { getBrandViolations } from '../brand-compliance';
import { useMediaPicker } from '../../use-media-picker';
import { useContentPackImport } from '../use-content-pack-import';
import { addBrandLogo, applyBrandColor, applyBrandFont } from './brand-actions';
import { useBrandKit } from '../brand-kit-context';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import type { Brand } from '@postmill-ai/frontend/components/settings/brand/use-brands';
import { withBrandColorRoles, withBrandLogoRoles } from '@postmill-ai/frontend/components/settings/brand/brand-visual-fields';
import { pageChildren } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.pages';

type BrandProfile = Brand;

interface FileItem {
  id: string;
  path: string;
  name: string;
}

interface BrandPanelProps {
  store: any;
}

export const BrandPanel: FC<BrandPanelProps> = ({ store }) => {
  const t = useT();
  const fetch = useFetch();
  const user = useUser();
  const toaster = useToaster();
  const importContentPack = useContentPackImport();
  const permissions = usePermissions();
  const canManage = !permissions.isResolved || permissions.hasPermission('brands', 'update');
  const selectedIds = store((s: any) => s.selectedIds);
  const selectedClip = store((s: any) => s.selectedClip);
  const out = store((s: any) => s.doc.outputs[s.currentOutput]);
  const currentPage = store((s: any) => s.currentPage);
  const [saving, setSaving] = useState(false);

  const {
    brands,
    activeBrand,
    customFonts,
    brandUnavailable,
    selectBrand,
    refreshBrands,
    refreshFonts,
  } = useBrandKit();
  const { uploadMany: uploadCustomFonts, uploading } = useUploadCustomFont(activeBrand?.id);
  const fileInputRef = React.useRef<HTMLInputElement>(null);
  const mutate = refreshBrands;
  const mutateCustomFonts = refreshFonts;

  const selectedElement = useMemo(() => {
    if (out?.tracks) {
      if (!selectedClip) return null;
      return out.tracks
        .find((track: any) => track.id === selectedClip.trackId)
        ?.clips.find((clip: any) => clip.id === selectedClip.clipId) || null;
    }
    if (selectedIds.length !== 1) return null;
    return out && pageChildren(out, currentPage).find(
      (el: any) => el.id === selectedIds[0]
    );
  }, [selectedIds, selectedClip, out, currentPage]);
  const selectedTrackType = out?.tracks
    ? out.tracks.find((track: any) => track.id === selectedClip?.trackId)?.type
    : selectedElement?.type;
  const canApplyColor = out?.tracks
    ? ['text', 'caption', 'shape'].includes(selectedTrackType)
    : !!selectedElement;

  const palette: string[] = useMemo(
    () => (Array.isArray(activeBrand?.palette) ? activeBrand!.palette! : []),
    [activeBrand]
  );

  const fontFamilies: string[] = useMemo(
    () =>
      Array.isArray(activeBrand?.fontFamilies)
        ? activeBrand!.fontFamilies!
        : [],
    [activeBrand]
  );

  const logoFileIds: string[] = useMemo(
    () =>
      Array.isArray(activeBrand?.logoFileIds) ? activeBrand!.logoFileIds! : [],
    [activeBrand]
  );

  const stickers = useMemo(
    () => activeBrand?.assets?.filter((asset) => asset.kind === 'sticker') || [],
    [activeBrand]
  );
  const stickerFileIds = useMemo(
    () => stickers.map((asset) => asset.fileId).filter((id): id is string => !!id).sort(),
    [stickers]
  );

  const brandEnforcement = store((s: any) => s.brandEnforcement);
  const brandAdminOverride = store((s: any) => s.brandAdminOverride);
  const doc = store((s: any) => s.doc);

  useEffect(() => {
    const enabled = !!activeBrand?.enforcement?.enabled;
    store.getState().setBrandEnforcement(enabled);
  }, [activeBrand, store]);

  const enforcementEnabled = activeBrand?.enforcement?.enabled ?? false;

  const brandFontList = useMemo(
    () => [...fontFamilies, ...customFonts.map((f) => f.family)],
    [fontFamilies, customFonts]
  );

  const violations = useMemo(
    () =>
      getBrandViolations(doc, {
        enforcement: brandEnforcement,
        adminOverride: brandAdminOverride,
        brandColors: palette,
        brandFonts: brandFontList,
      }),
    [doc, brandEnforcement, brandAdminOverride, palette, brandFontList]
  );

  const canAdminOverride = user?.role === 'owner' || user?.role === 'admin';

  const referencedFileIds = useMemo(() => [...new Set([
    ...logoFileIds,
    activeBrand?.introFileId,
    activeBrand?.outroFileId,
  ].filter((id): id is string => !!id))].sort(), [logoFileIds, activeBrand?.introFileId, activeBrand?.outroFileId]);
  const {
    data: files,
    error: filesError,
    mutate: mutateFiles,
  } = useSWR(
    `brand-files-${user.orgId}-${activeBrand?.id || 'general'}-${referencedFileIds.join(',')}`,
    async () => {
      if (!referencedFileIds.length) return { results: [] };
      const res = await fetch(`/files/by-ids?ids=${encodeURIComponent(referencedFileIds.join(','))}`);
      if (!res.ok) throw new Error('Failed to load files');
      return res.json() as Promise<{ results: FileItem[] }>;
    },
    { keepPreviousData: true }
  );

  const fileById = useMemo(() => {
    const map = new Map<string, FileItem>();
    (files?.results || []).forEach((f) => map.set(f.id, f));
    return map;
  }, [files]);

  const { data: stickerFiles, error: stickerFilesError } = useSWR(
    `brand-sticker-files-${user.orgId}-${activeBrand?.id || 'general'}-${stickerFileIds.join(',')}`,
    async () => {
      if (!stickerFileIds.length) return { results: [] };
      const res = await fetch(`/files/by-ids?ids=${encodeURIComponent(stickerFileIds.join(','))}`);
      if (!res.ok) throw new Error('Failed to load stickers');
      return res.json() as Promise<{ results: FileItem[] }>;
    },
    { revalidateOnFocus: false }
  );
  const stickerFileById = useMemo(
    () => new Map((stickerFiles?.results || []).map((file) => [file.id, file])),
    [stickerFiles]
  );

  // Surface the files-load failure from an effect, not inline in render (a
  // render-time toaster.show fires on every render and warns about setState in
  // render).
  useEffect(() => {
    if (filesError && !files) toaster.show(t('designer_couldnt_load_files', "Couldn't load files"), 'warning');
  }, [filesError, files, toaster, t]);
  useEffect(() => {
    if (stickerFilesError && !stickerFiles) toaster.show(t('designer_couldnt_load_stickers', "Couldn't load stickers"), 'warning');
  }, [stickerFilesError, stickerFiles, toaster, t]);

  const handleColorClick = useCallback(
    (color: string) => {
      applyBrandColor(store, color);
    },
    [store]
  );

  const handleFontClick = useCallback(
    (font: string) => {
      applyBrandFont(store, font);
    },
    [store]
  );

  const persist = useCallback(
    async (patch: Partial<BrandProfile>) => {
      if (!activeBrand || !canManage) return;
      setSaving(true);
      try {
        const res = await fetch(`/brands/${activeBrand.id}`, {
          method: 'PUT',
          body: JSON.stringify({
            fontFamilies: activeBrand.fontFamilies || [],
            enforcement: activeBrand.enforcement || {},
            ...patch,
            palette: withBrandColorRoles(
              patch.palette ?? activeBrand.palette ?? [],
              activeBrand.colorRoles,
            ),
            logoFileIds: withBrandLogoRoles(
              patch.logoFileIds ?? activeBrand.logoFileIds ?? [],
              activeBrand.logoRoles,
            ),
          }),
        });
        if (!res.ok) {
          toaster.show(t('designer_failed_save_brand_kit', 'Failed to save brand kit'), 'warning');
          return;
        }
        toaster.show(t('designer_brand_kit_saved', 'Brand kit saved'), 'success');
        mutate();
      } finally {
        setSaving(false);
      }
    },
    [activeBrand, canManage, fetch, toaster, mutate, t]
  );

  const toggleLogo = useCallback(
    (fileId: string) => {
      const next = logoFileIds.includes(fileId)
        ? logoFileIds.filter((id) => id !== fileId)
        : [...logoFileIds, fileId];
      persist({ logoFileIds: next });
    },
    [logoFileIds, persist]
  );

  const addLogoToCanvas = useCallback(
    (file: FileItem) => {
      void addBrandLogo(store, file);
    },
    [store]
  );

  const handleModalSelect = useCallback((item: {
    source: 'stock' | 'file';
    url: string;
    fileId?: string;
    width: number;
    height: number;
    type: 'image' | 'video' | 'audio';
  }) => {
    if (item.type !== 'image' || !item.fileId) return;
    if (!logoFileIds.includes(item.fileId)) {
      persist({ logoFileIds: [...logoFileIds, item.fileId] });
      void mutateFiles();
    }
  }, [logoFileIds, persist, mutateFiles]);

  const setBrandVideo = useCallback(
    (slot: 'introFileId' | 'outroFileId', fileId: string | null) => {
      persist({ [slot]: fileId } as Partial<BrandProfile>);
      if (fileId) void mutateFiles();
    },
    [persist, mutateFiles]
  );

  const mediaPicker = useMediaPicker({
    title: t('save_logo_to_brand_kit', 'Save logo to Brand Kit'),
    requireFile: true,
    onSelect: handleModalSelect,
  });

  const introPicker = useMediaPicker({
    title: t('designer_brand_intro', 'Intro video'),
    kinds: ['video'],
    onSelect: async (item) => {
      try {
        const resolved = await importContentPack(item);
        setBrandVideo('introFileId', resolved.fileId || null);
      } catch (error) {
        toaster.show((error as Error).message || t('import_failed', 'Import failed'), 'warning');
      }
    },
  });
  const outroPicker = useMediaPicker({
    title: t('designer_brand_outro', 'Outro video'),
    kinds: ['video'],
    onSelect: async (item) => {
      try {
        const resolved = await importContentPack(item);
        setBrandVideo('outroFileId', resolved.fileId || null);
      } catch (error) {
        toaster.show((error as Error).message || t('import_failed', 'Import failed'), 'warning');
      }
    },
  });

  const handleFontUpload = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files || []);
      if (!files.length) return;
      await uploadCustomFonts(files);
      if (fileInputRef.current) fileInputRef.current.value = '';
    },
    [uploadCustomFonts]
  );

  const handleFontDelete = useCallback(
    async (font: CustomFontEntry) => {
      try {
        const query = activeBrand?.id ? `?brandId=${encodeURIComponent(activeBrand.id)}` : '';
        const res = await fetch(`/media/fonts/${font.fileId}${query}`, {
          method: 'DELETE',
        });
        if (!res.ok) {
          toaster.show(t('designer_failed_remove_font', 'Failed to remove font'), 'warning');
          return;
        }
        toaster.show(t('designer_font_removed', 'Font removed'), 'success');
        mutateCustomFonts();
      } catch {
        toaster.show(t('designer_failed_remove_font', 'Failed to remove font'), 'warning');
      }
    },
    [activeBrand?.id, fetch, toaster, mutateCustomFonts, t]
  );

  // Distinguish loading (brands === undefined) from empty (no profiles). The
  // early return must sit AFTER every hook — `doc.mode` is read below via the
  // already-hoisted `doc` selector, never a fresh conditional `store(...)` hook,
  // which previously crashed the panel with a hook-count mismatch once brands
  // loaded.
  if (brands === undefined) {
    return (
      <div className="text-newTextColor/60 text-[12px] text-center py-8">
        {t('designer_loading_brand_profiles', 'Loading brand profiles…')}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between">
          <div className="text-[12px] font-medium text-textColor/60 uppercase tracking-wider">
            {t('designer_brand_profile', 'Brand / General Mode')}
          </div>
          {saving && (
            <span className="text-[11px] text-newTextColor/60">{t('designer_saving_ellipsis', 'Saving…')}</span>
          )}
        </div>
        <select
          aria-label={t('designer_brand_profile', 'Brand / General Mode')}
          value={brandUnavailable ? doc.brandProfileId : activeBrand?.id || ''}
          onChange={(event) => selectBrand(event.target.value || null)}
          className="w-full h-[34px] px-[8px] rounded-[6px] bg-newBgColor border border-studioBorder text-[13px] text-textColor outline-hidden focus:border-designerAccent"
        >
          <option value="">{t('designer_general_mode_no_rules', 'General Mode — No brand rules')}</option>
          {brands.filter((brand) => brand.enabled).map((brand) => (
            <option key={brand.id} value={brand.id}>
              {brand.isDefault
                ? t('designer_default_brand', '{{name}} — Default', { name: brand.name })
                : brand.name}
            </option>
          ))}
          {brandUnavailable && (
            <option value={doc.brandProfileId}>{t('brand_unavailable', 'Unavailable brand')}</option>
          )}
        </select>
        {brandUnavailable && (
          <div className="text-[11px] text-dangerText">
            {t('brand_unavailable_explanation', 'This brand no longer exists or is disabled. Choose General Mode or another Brand Kit.')}
          </div>
        )}
      </div>

      {/* Brand enforcement (T-38) */}
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <span className="text-[12px] font-medium text-textColor/60 uppercase tracking-wider">
            {t('designer_brand_enforcement', 'Brand Enforcement')}
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={enforcementEnabled}
            aria-label={t('designer_brand_enforcement', 'Brand Enforcement')}
            disabled={!activeBrand || !canManage}
            onClick={() =>
              persist({
                enforcement: { enabled: !enforcementEnabled },
              })
            }
            className={`relative w-[40px] h-[22px] rounded-full transition-colors ${
              enforcementEnabled ? 'bg-purple-500' : 'bg-studioBorder'
            }`}
          >
            <span
              className={`absolute top-[2px] left-[2px] w-[18px] h-[18px] rounded-full bg-white transition-transform ${
                enforcementEnabled ? 'translate-x-[18px]' : ''
              }`}
            />
          </button>
        </div>
        <div className="text-[11px] text-newTextColor/65">
          {t('designer_brand_enforcement_desc', 'When on, only brand colors and fonts can be used.')}
        </div>

        {brandEnforcement && violations.length > 0 && (
          <div className="rounded-[6px] border border-red-400/30 bg-red-400/10 p-2">
            <div className="text-[11px] text-dangerText font-medium mb-1">
              {t('designer_off_brand_detected', 'Off-brand elements detected')}
            </div>
            <ul className="text-[10px] text-newTextColor/60 list-disc pl-4 space-y-0.5 max-h-[120px] overflow-y-auto">
              {violations.slice(0, 5).map((v, i) => (
                <li key={i}>{t(v.key, v.text, v.vars)}</li>
              ))}
              {violations.length > 5 && (
                <li>{t('designer_and_more_count', '…and {{count}} more', { count: violations.length - 5 })}</li>
              )}
            </ul>
          </div>
        )}

        {brandEnforcement && canAdminOverride && (
          <label className="flex items-center gap-2 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={brandAdminOverride}
              onChange={(e) =>
                store.getState().setBrandAdminOverride(e.target.checked)
              }
              className="accent-purple-500 w-[14px] h-[14px]"
            />
            <span className="text-[11px] text-newTextColor/70">
              {t('designer_admin_override_desc', 'Admin override — allow save/export')}
            </span>
          </label>
        )}
      </div>

      {/* Logos (E5) */}
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <ProviderIcon identifier="LOCAL" name="Storage" size={16} />
          <span className="text-[12px] font-medium text-textColor/60 uppercase tracking-wider">
            {t('designer_logos', 'Logos')}
          </span>
        </div>

        <button
          type="button"
          disabled={!activeBrand || !canManage}
          onClick={mediaPicker.open}
          className="w-full px-3 py-2 rounded-lg text-[12px] font-medium bg-designerAccent text-white hover:bg-designerAccent/80 disabled:opacity-50"
        >
          {t('save_logo_to_brand_kit', 'Save logo to Brand Kit…')}
        </button>
      {mediaPicker.element}

        {logoFileIds.length > 0 && (
          <div className="grid grid-cols-3 gap-2">
            {logoFileIds.map((id) => {
              const file = fileById.get(id);
              return (
                <div key={id} className="group relative aspect-square rounded-lg overflow-hidden border border-designerAccent bg-newBgColorInner">
                  <button
                    type="button"
                    onClick={() => file && addLogoToCanvas(file)}
                    title={file ? t('designer_add_file_to_canvas', 'Add {{name}} to canvas', { name: file.name }) : id}
                    className="w-full h-full"
                  >
                    {file ? (
                      // eslint-disable-next-line @next/next/no-img-element -- external media file
                      <img
                        src={file.path}
                        alt={file.name}
                        className="w-full h-full object-contain p-1"
                        loading="lazy"
                      />
                    ) : (
                      <span className="flex items-center justify-center w-full h-full text-[10px] text-newTextColor/60">
                        ?
                      </span>
                    )}
                  </button>
                  {canManage && (
                    <button
                      type="button"
                      onClick={() => toggleLogo(id)}
                      aria-label={t('remove_logo', 'Remove logo')}
                      className="absolute top-1 end-1 w-5 h-5 rounded-full bg-newBgColorInner border border-studioBorder text-dangerText opacity-0 group-hover:opacity-100 focus:opacity-100"
                    >
                      ×
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}

      </div>

      <div className="flex flex-col gap-2">
        <div className="text-[12px] font-medium text-textColor/60 uppercase tracking-wider">
          {t('designer_stickers', 'Stickers')}
        </div>
        {stickers.length > 0 && (
          <div className="grid grid-cols-3 gap-2">
            {stickers.map((asset, index) => {
              const file = asset.fileId ? stickerFileById.get(asset.fileId) : undefined;
              const caption = asset.caption || file?.name || t('designer_sticker', 'Sticker');
              return (
                <button
                  key={asset.fileId || asset.url || index}
                  type="button"
                  disabled={!file}
                  onClick={() => file && void addBrandLogo(store, file)}
                  title={file ? t('designer_add_sticker_to_canvas', 'Add {{name}} to canvas', { name: caption }) : caption}
                  className="group relative aspect-square rounded-lg overflow-hidden border border-studioBorder bg-newBgColorInner disabled:opacity-50"
                  style={{
                    backgroundImage: 'repeating-conic-gradient(var(--studio-border) 0% 25%, var(--new-bgColorInner) 0% 50%)',
                    backgroundSize: '12px 12px',
                  }}
                >
                  {file ? (
                    // eslint-disable-next-line @next/next/no-img-element -- external media file
                    <img src={file.path} alt={caption} className="w-full h-full object-contain p-2" loading="lazy" />
                  ) : (
                    <span className="flex items-center justify-center w-full h-full text-[10px] text-newTextColor/60">?</span>
                  )}
                </button>
              );
            })}
          </div>
        )}
        {activeBrand && stickers.length === 0 && (
          <div className="text-[11px] text-newTextColor/60">
            {t('designer_stickers_empty', 'No stickers yet. Remove a background, then choose Save as sticker.')}
          </div>
        )}
        {!activeBrand && (
          <div className="text-[11px] text-newTextColor/60">
            {t('designer_stickers_choose_brand', 'Choose a Brand Kit to reuse saved stickers.')}
          </div>
        )}
      </div>

      {/* Intro / Outro */}
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <ProviderIcon identifier="LOCAL" name="Storage" size={16} />
          <span className="text-[12px] font-medium text-textColor/60 uppercase tracking-wider">
            {t('designer_intro_outro', 'Intro / Outro')}
          </span>
        </div>

        {/* Chosen intro/outro, set through the media picker — the panel holds
            settings, not a file browser. */}
        {(['intro', 'outro'] as const).map((slot) => {
          const key = slot === 'intro' ? 'introFileId' : 'outroFileId';
          const fileId = (activeBrand as BrandProfile | undefined)?.[key] || null;
          const file = fileId ? fileById.get(fileId) : undefined;
          const picker = slot === 'intro' ? introPicker : outroPicker;
          return (
            <div key={slot} className="flex items-center gap-2">
              <button
                type="button"
                onClick={picker.open}
                disabled={!activeBrand || !canManage}
                className="flex-1 px-3 py-2 rounded-lg text-[12px] border border-studioBorder text-textColor hover:bg-boxHover transition-colors text-start truncate disabled:opacity-50"
              >
                {file?.name ||
                  (fileId
                    ? t('designer_brand_video_set', '{{slot}} set', { slot })
                    : slot === 'intro'
                      ? t('designer_choose_intro', 'Choose intro video…')
                      : t('designer_choose_outro', 'Choose outro video…'))}
              </button>
              {canManage && fileId && (
                <button
                  type="button"
                  onClick={() => setBrandVideo(key, null)}
                  aria-label={t('remove', 'Remove')}
                  className="shrink-0 w-7 h-7 rounded-md text-textColor/60 hover:bg-studioBorder/40 hover:text-textColor"
                >
                  ✕
                </button>
              )}
            </div>
          );
        })}
        {introPicker.element}
        {outroPicker.element}

        {doc.mode === 'video' && (
          <div className="flex gap-2">
            <button
              type="button"
              disabled={!activeBrand?.introFileId}
              onClick={() => {
                const state = store.getState();
                const file = fileById.get(activeBrand?.introFileId || '');
                if (!file || state.doc.mode !== 'video') return;
                const vo = state.doc.outputs[state.currentOutput] as any;
                let track = vo.tracks?.find((t: any) => t.type === 'video');
                if (!track) {
                  state.addTrack(state.currentOutput, 'video');
                  track = (store.getState().doc.outputs[state.currentOutput] as any).tracks.find((t: any) => t.type === 'video');
                }
                if (!track) return;
                const maxIntroMs = Math.min(5000, vo.durationMs / 4);
                state.addClip(state.currentOutput, track.id, {
                  id: '',
                  startMs: 0,
                  endMs: maxIntroMs,
                  src: file.path,
                  fileId: file.id,
                  width: vo.width,
                  height: vo.height,
                });
                state.pushHistory();
                toaster.show(t('designer_intro_added_to_timeline', 'Intro added to timeline'), 'success');
              }}
              className="flex-1 px-2 py-1.5 rounded-sm text-[11px] border border-designerAccent/30 text-btnPrimaryAccent hover:bg-designerAccent/10 disabled:opacity-40"
            >
              {t('designer_apply_intro', 'Apply intro')}
            </button>
            <button
              type="button"
              disabled={!activeBrand?.outroFileId}
              onClick={() => {
                const state = store.getState();
                const file = fileById.get(activeBrand?.outroFileId || '');
                if (!file || state.doc.mode !== 'video') return;
                const vo = state.doc.outputs[state.currentOutput] as any;
                let track = vo.tracks?.find((t: any) => t.type === 'video');
                if (!track) {
                  state.addTrack(state.currentOutput, 'video');
                  track = (store.getState().doc.outputs[state.currentOutput] as any).tracks.find((t: any) => t.type === 'video');
                }
                if (!track) return;
                const maxOutroMs = Math.min(5000, vo.durationMs / 4);
                state.addClip(state.currentOutput, track.id, {
                  id: '',
                  startMs: vo.durationMs - maxOutroMs,
                  endMs: vo.durationMs,
                  src: file.path,
                  fileId: file.id,
                  width: vo.width,
                  height: vo.height,
                });
                state.pushHistory();
                toaster.show(t('designer_outro_added_to_timeline', 'Outro added to timeline'), 'success');
              }}
              className="flex-1 px-2 py-1.5 rounded-sm text-[11px] border border-designerAccent/30 text-btnPrimaryAccent hover:bg-designerAccent/10 disabled:opacity-40"
            >
              {t('designer_apply_outro', 'Apply outro')}
            </button>
          </div>
        )}
      </div>

      {/* Palette (E5) */}
      {palette.length > 0 && (
        <div className="flex flex-col gap-2">
          <div className="text-[12px] font-medium text-textColor/60 uppercase tracking-wider">
            {t('designer_palette', 'Palette')}
          </div>
          <div className="flex flex-wrap gap-2">
            {palette.map((color, i) => (
              <button
                key={i}
                onClick={() => handleColorClick(color)}
                disabled={!canApplyColor}
                className={`w-8 h-8 rounded-[6px] border-2 border-studioBorder hover:scale-110 transition-all ${
                  !canApplyColor ? 'opacity-40 cursor-not-allowed' : 'cursor-pointer'
                }`}
                style={{ backgroundColor: color }}
                title={color}
              />
            ))}
          </div>
          {!canApplyColor && (
            <div className="text-[11px] text-newTextColor/60">
              {t('designer_select_element_apply_color', 'Select an element to apply color')}
            </div>
          )}
        </div>
      )}

      {/* Fonts (E5) */}
      {fontFamilies.length > 0 && (
        <div className="flex flex-col gap-2">
          <div className="text-[12px] font-medium text-textColor/60 uppercase tracking-wider">
            {t('designer_fonts', 'Fonts')}
          </div>
          <div className="flex flex-col gap-1">
            {fontFamilies.map((font, i) => (
              <button
                key={i}
                onClick={() => handleFontClick(font)}
                disabled={selectedTrackType !== 'text' && selectedTrackType !== 'caption'}
                className={`text-left px-3 py-2 rounded-[6px] border border-studioBorder text-[13px] transition-all ${
                  selectedTrackType !== 'text' && selectedTrackType !== 'caption'
                    ? 'opacity-40 cursor-not-allowed text-textColor/60'
                    : 'text-textColor hover:border-designerAccent hover:bg-boxHover cursor-pointer'
                }`}
                style={{ fontFamily: font }}
              >
                {font}
              </button>
            ))}
          </div>
          {(selectedTrackType !== 'text' && selectedTrackType !== 'caption') && (
            <div className="text-[11px] text-newTextColor/60">
              {t('designer_select_text_apply_font', 'Select a text element to apply font')}
            </div>
          )}
        </div>
      )}

      {/* Custom Fonts (T-32) */}
      <div className="flex flex-col gap-2">
        <div className="text-[12px] font-medium text-textColor/60 uppercase tracking-wider">
          {t('designer_brand_fonts', 'Brand Fonts')}
        </div>

        {customFonts.length > 0 && (
          <div className="flex flex-col gap-1">
            {customFonts.map((f) => (
              <div
                key={`${f.fileId}-${f.weights.join(',')}-${f.italic ? 'i' : 'n'}`}
                className="flex items-center justify-between px-3 py-2 rounded-[6px] border border-studioBorder bg-newBgColorInner"
              >
                <div className="flex-1 min-w-0">
                  <button
                    type="button"
                    onClick={() => handleFontClick(f.family)}
                    disabled={selectedTrackType !== 'text' && selectedTrackType !== 'caption'}
                    className={`text-left w-full text-[13px] truncate ${
                      selectedTrackType !== 'text' && selectedTrackType !== 'caption'
                        ? 'text-textColor/60'
                        : 'text-textColor hover:text-btnPrimaryAccent cursor-pointer'
                    }`}
                    style={{ fontFamily: `"${f.family}"` }}
                  >
                    {f.family}
                  </button>
                  {!fontServerRenderable(f) && (
                    <div className="text-[10px] text-amber-400/80">
                      {t('designer_font_no_server_render', 'Not used in server-rendered exports (WOFF2)')}
                    </div>
                  )}
                </div>
                {canManage && activeBrand && (
                  <button
                    type="button"
                    onClick={() => handleFontDelete(f)}
                    className="ml-2 w-5 h-5 rounded-full border border-studioBorder text-[11px] text-textColor/60 hover:text-dangerText hover:border-red-400 flex items-center justify-center shrink-0 transition-colors"
                    title={t('designer_remove_font', 'Remove {{name}}', { name: f.family })}
                  >
                    ✕
                  </button>
                )}
              </div>
            ))}
          </div>
        )}

        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept=".ttf,.otf,.woff2"
          onChange={handleFontUpload}
          className="hidden"
        />
        <button
          type="button"
          disabled={uploading || !canManage}
          onClick={() => fileInputRef.current?.click()}
          className="w-full py-2 rounded-[6px] border border-dashed border-studioBorder text-[12px] text-textColor/60 hover:text-textColor hover:border-designerAccent bg-newBgColorInner transition-colors"
        >
          {uploading ? t('designer_uploading_ellipsis', 'Uploading...') : t('designer_upload_font_cta', '+ Upload font (.ttf, .otf, .woff2)')}
        </button>
      </div>

      {palette.length === 0 &&
        fontFamilies.length === 0 &&
        logoFileIds.length === 0 &&
        stickers.length === 0 &&
        customFonts.length === 0 && (
          <div className="text-newTextColor/60 text-[12px]">
            {t('designer_brand_empty_state', 'This brand has no palette, fonts, logos, or stickers configured yet.')}
          </div>
        )}
    </div>
  );
};
