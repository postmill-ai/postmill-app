'use client';

import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useState } from 'react';
import useSWR from 'swr';
import { StepFrame } from '@postmill-ai/frontend/components/setup/step-frame';
import { useBrands } from '@postmill-ai/frontend/components/settings/brand/use-brands';
import type { FetchError } from '@postmill-ai/frontend/components/settings/shared/fetch-error';
import { createBrand } from '@postmill-ai/frontend/components/settings/brand/create-brand';
import { withBrandColorRoles, withBrandLogoRoles } from '@postmill-ai/frontend/components/settings/brand/brand-visual-fields';
import { useMediaPicker } from '@postmill-ai/frontend/components/media-tools/use-media-picker';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { useUser } from '@postmill-ai/frontend/components/layout/user.context';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { Button } from '@postmill-ai/react/form/button';
import { Input } from '@postmill-ai/react/form/input';
import type { BrandColorRole, BrandLogoRole } from '@postmill-ai/nestjs-libraries/brands/brand-kit';

export interface SetupBrandHandle {
  continue: () => Promise<boolean>;
}

type PaletteEntry = { hex: string; role?: BrandColorRole };

const responseError = async (response: Response, fallback: string) => {
  const body = await response.json().catch(() => ({}));
  return typeof body?.message === 'string' && body.message ? body.message : fallback;
};

export const StepBrand = forwardRef<SetupBrandHandle>(function StepBrand(_, ref) {
  const t = useT();
  const fetch = useFetch();
  const user = useUser();
  const { show: showToast } = useToaster();
  const permissions = usePermissions();
  const { data: brands, error, isLoading, mutate } = useBrands();
  // Pattern C fetch error: translate by messageKey when present, else show the raw message.
  const fetchError = error as FetchError | undefined;
  const loadError = fetchError?.messageKey
    ? t(fetchError.messageKey, fetchError.message)
    : fetchError?.message;
  const existingBrand = useMemo(
    () => brands?.find((brand) => brand.isDefault) || brands?.[0],
    [brands],
  );
  const [brandId, setBrandId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [palette, setPalette] = useState<PaletteEntry[]>([]);
  const [logoFileIds, setLogoFileIds] = useState<string[]>([]);
  const [logoRoles, setLogoRoles] = useState<Partial<Record<string, BrandLogoRole>>>({});
  const [newColor, setNewColor] = useState('#2B5CD3');
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!existingBrand || dirty) return;
    setBrandId(existingBrand.id);
    setName(existingBrand.name);
    setPalette((existingBrand.palette || []).map((hex, index) => ({
      hex,
      role: existingBrand.colorRoles?.find((assignment) => assignment.index === index)?.role,
    })));
    setLogoFileIds(existingBrand.logoFileIds || []);
    setLogoRoles(Object.fromEntries(
      (existingBrand.logoRoles || []).map((assignment) => [assignment.fileId, assignment.role]),
    ));
  }, [existingBrand, dirty]);

  const mainLogoId = logoFileIds.find((id) => logoRoles[id] === 'main');
  const { data: logoFiles } = useSWR(
    mainLogoId ? `setup-brand-logo-${mainLogoId}` : null,
    async () => {
      const response = await fetch(`/files/by-ids?ids=${encodeURIComponent(mainLogoId!)}`);
      if (!response.ok) throw new Error('Failed to load brand logo');
      return response.json() as Promise<{ results: Array<{ id: string; path: string; name: string }> }>;
    },
    { revalidateOnFocus: false },
  );
  const mainLogo = logoFiles?.results.find((file) => file.id === mainLogoId);

  const updateDirty = useCallback(() => setDirty(true), []);
  const logoPicker = useMediaPicker({
    title: t('setup_brand_logo', 'Main logo'),
    kinds: ['image'],
    requireFile: true,
    importName: 'brand-logo',
    onSelect: (item) => {
      if (!item.fileId) return;
      const selectedId = item.fileId;
      setLogoFileIds((current) => current.includes(selectedId) ? current : [...current, selectedId]);
      setLogoRoles((current) => ({
        ...Object.fromEntries(Object.entries(current).filter(([id, role]) => id !== selectedId && role !== 'main')),
        [selectedId]: 'main',
      }));
      setDirty(true);
    },
  });

  const addColor = useCallback(() => {
    const hex = newColor.trim().toLowerCase();
    if (!/^#[0-9a-f]{6}$/.test(hex) || palette.some((entry) => entry.hex === hex)) return;
    setPalette((current) => [...current, { hex }]);
    setDirty(true);
  }, [newColor, palette]);

  const save = useCallback(async () => {
    // A failed brand-list load is not an empty brand list. Keep Continue from
    // treating it as one until a retry succeeds; Skip remains available.
    if (isLoading || loadError) return false;
    if (!dirty) return true;
    const trimmedName = name.trim();
    if (!trimmedName) {
      showToast(t('brand_name_missing', 'Name is required'), 'warning');
      return false;
    }
    setSaving(true);
    const failureMessage = brandId
      ? t('save_failed', 'Failed to save')
      : t('brand_create_failed', 'Failed to create brand');
    try {
      const body = {
        name: trimmedName,
        palette: withBrandColorRoles(
          palette.map((entry) => entry.hex),
          palette.flatMap((entry, index) => entry.role ? [{ index, hex: entry.hex, role: entry.role }] : []),
        ),
        logoFileIds: withBrandLogoRoles(
          logoFileIds,
          Object.entries(logoRoles).flatMap(([fileId, role]) => role ? [{ fileId, role }] : []),
        ),
      };
      const saved = brandId
        ? await (async () => {
            const response = await fetch(`/brands/${brandId}`, {
              method: 'PUT',
              body: JSON.stringify(body),
            });
            if (!response.ok) throw new Error(await responseError(response, failureMessage));
            return response.json();
          })()
        : await createBrand(fetch, body, failureMessage);
      setBrandId(saved.id);
      setDirty(false);
      await mutate();
      return true;
    } catch (error) {
      showToast(error instanceof Error ? error.message : failureMessage, 'warning');
      return false;
    } finally {
      setSaving(false);
    }
  }, [isLoading, loadError, dirty, name, palette, logoFileIds, logoRoles, brandId, fetch, t, showToast, mutate]);

  useImperativeHandle(ref, () => ({ continue: save }), [save]);

  const canEdit = !permissions.isResolved || permissions.hasPermission(
    'brands',
    brandId ? 'update' : 'create',
  );
  const hasBrandKits = !!user?.tier?.brand_kits;
  const available = hasBrandKits && canEdit;

  return (
    <StepFrame
      title={t('setup_brand_title', 'Your brand')}
      subtitle={t(
        'setup_brand_subtitle',
        'Add your name, main logo, and colors now or later in Brand Studio.',
      )}
    >
      {isLoading ? (
        <div className="max-w-[680px] bg-newBgColorInner border border-newTableBorder rounded-[12px] p-[20px]">
          <p role="status" className="text-[13px] text-newTableText">{t('setup_brand_loading', 'Loading your brand...')}</p>
        </div>
      ) : !available ? (
        <div className="max-w-[680px] bg-newBgColorInner border border-newTableBorder rounded-[12px] p-[20px]">
          <p className="text-[14px] text-textColor font-[500]">{t('setup_brand_unavailable_title', 'Brand Kits are not available here')}</p>
          <p className="text-[13px] text-newTableText mt-[6px]">
            {t('setup_brand_unavailable_body', 'Skip this optional step. You can review your plan or ask an administrator to set up a brand later.')}
          </p>
        </div>
      ) : loadError && !existingBrand ? (
        <div role="alert" className="max-w-[680px] bg-newBgColorInner border border-newTableBorder rounded-[12px] p-[20px]">
          <p className="text-[14px] font-[500] text-dangerText">{loadError}</p>
          <Button secondary onClick={() => { void mutate(); }} className="mt-[12px]">
            {t('try_again', 'Try again')}
          </Button>
        </div>
      ) : (
        <div className="max-w-[680px] flex flex-col gap-[20px] bg-newBgColorInner border border-newTableBorder rounded-[12px] p-[20px]">
          {loadError && (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-[12px] rounded-[8px] border border-newTableBorder p-[12px] text-[13px] text-dangerText">
              {t('brand_refresh_failed', 'Some brand details could not be refreshed.')}
              <Button secondary onClick={() => { void mutate(); }}>{t('try_again', 'Try again')}</Button>
            </div>
          )}
          <Input
            disableForm
            label={t('setup_brand_name', 'Brand name')}
            aria-label={t('setup_brand_name', 'Brand name')}
            name="setup-brand-name"
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              updateDirty();
            }}
            placeholder={t('setup_brand_name_placeholder', 'For example, Northstar Social')}
          />

          <div className="flex flex-col gap-[10px]">
            <div className="text-[14px] font-[500] text-textColor">{t('setup_brand_logo', 'Main logo')}</div>
            <div className="flex items-center gap-[12px]">
              <div className="w-[64px] h-[64px] rounded-[8px] border border-newTableBorder bg-newBgColor flex items-center justify-center overflow-hidden text-[11px] text-newTableText">
                {mainLogo ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={mainLogo.path} alt={mainLogo.name} className="w-full h-full object-contain p-[4px]" />
                ) : mainLogoId ? t('setup_brand_logo_selected', 'Logo selected') : t('setup_brand_no_logo', 'No logo')}
              </div>
              <div className="flex gap-[12px]">
                <Button onClick={logoPicker.open} className="bg-transparent! border border-newTableBorder text-textColor!">
                  {mainLogoId ? t('replace', 'Replace') : t('setup_brand_choose_logo', 'Choose logo')}
                </Button>
                {mainLogoId && (
                  <Button
                    onClick={() => {
                      setLogoFileIds((current) => current.filter((id) => id !== mainLogoId));
                      setLogoRoles((current) => {
                        const next = { ...current };
                        delete next[mainLogoId];
                        return next;
                      });
                      setDirty(true);
                    }}
                    className="bg-transparent! text-dangerText!"
                  >
                    {t('remove', 'Remove')}
                  </Button>
                )}
              </div>
            </div>
          </div>

          <div className="flex flex-col gap-[10px]">
            <div className="text-[14px] font-[500] text-textColor">{t('setup_brand_colours', 'Brand colors')}</div>
            <div className="flex flex-wrap items-center gap-[10px]">
              {palette.map((entry, index) => (
                <div key={`${entry.hex}-${index}`} className="flex items-center gap-[6px] border border-newTableBorder rounded-[8px] px-[8px] py-[6px]">
                  <span className="w-[20px] h-[20px] rounded-[4px] border border-newTableBorder" style={{ backgroundColor: entry.hex }} />
                  <span className="text-[12px] text-newTableText">{entry.hex}</span>
                  <Button
                    aria-label={t('setup_brand_remove_colour', 'Remove {{color}}', { color: entry.hex, colour: entry.hex })}
                    onClick={() => {
                      setPalette((current) => current.filter((_, colorIndex) => colorIndex !== index));
                      setDirty(true);
                    }}
                    className="bg-transparent! text-dangerText! p-0!"
                  >
                    ×
                  </Button>
                </div>
              ))}
              {palette.length === 0 && <span className="text-[12px] text-newTableText">{t('no_colors_yet', 'No colors yet')}</span>}
            </div>
            <div className="flex items-end gap-[8px]">
              <input
                type="color"
                value={newColor}
                onChange={(event) => setNewColor(event.target.value)}
                aria-label={t('setup_brand_colour_picker', 'Brand color')}
                className="w-[40px] h-[40px] rounded-[6px] border border-newTableBorder bg-transparent cursor-pointer p-0"
              />
              <Input
                disableForm
                label={t('setup_brand_hex_colour', 'Hex color')}
                aria-label={t('setup_brand_hex_colour', 'Hex color')}
                name="setup-brand-colour"
                value={newColor}
                onChange={(event) => setNewColor(event.target.value)}
                className="w-[130px]"
              />
              <Button onClick={addColor} className="bg-transparent! border border-newTableBorder text-textColor!">
                {t('add_color', 'Add color')}
              </Button>
            </div>
          </div>
          {saving && <p role="status" className="text-[13px] text-newTableText">{t('saving', 'Saving...')}</p>}
        </div>
      )}
      {logoPicker.element}
    </StepFrame>
  );
});
