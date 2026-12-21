'use client';

import React, { useCallback, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Button } from '@postmill-ai/react/form/button';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import i18next from '@postmill-ai/react/translation/i18next';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { deleteDialog } from '@postmill-ai/react/helpers/delete.dialog';
import { useBrands, type Brand } from '@postmill-ai/frontend/components/settings/brand/use-brands';
import type { FetchError } from '@postmill-ai/frontend/components/settings/shared/fetch-error';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { useMediaPicker } from '@postmill-ai/frontend/components/media-tools/use-media-picker';
import { KebabMenu, type KebabMenuItem } from '@postmill-ai/frontend/components/ui/kebab-menu';
import { EmptyState } from '@postmill-ai/frontend/components/ui/empty-state';
import { withBrandLogoRoles } from './brand-visual-fields';
import { NewBrandDialog } from './new-brand-dialog';
import { useBrandCardLogos } from './use-brand-card-logos';
import {
  getBrandCardLogoId,
  getBrandFontCount,
  getBrandInitials,
  getBrandPrimaryFont,
} from './brand-card';

const CARD_GRID = 'grid grid-cols-1 gap-[16px] sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4';

export const BrandList = () => {
  const t = useT();
  const fetch = useFetch();
  const toaster = useToaster();
  const router = useRouter();
  const permissions = usePermissions();
  const { openModal } = useModals();
  const canCreate = !permissions.isResolved || permissions.hasPermission('brands', 'create');
  const canUpdate = !permissions.isResolved || permissions.hasPermission('brands', 'update');
  const canDelete = !permissions.isResolved || permissions.hasPermission('brands', 'delete');
  const { data: brands, error, isLoading, mutate: refetchBrands } = useBrands();
  const { data: logoFiles, mutate: refetchLogos } = useBrandCardLogos(brands);
  const [logoTarget, setLogoTarget] = useState<Brand | null>(null);
  const [logoSavingId, setLogoSavingId] = useState<string | null>(null);
  // Pattern C fetch error: translate by messageKey when present, else show the raw message.
  const fetchError = error as FetchError | undefined;
  const loadError = fetchError?.messageKey
    ? t(fetchError.messageKey, fetchError.message)
    : fetchError?.message;

  const fileById = useMemo(
    () => new Map((logoFiles?.results || []).map((file) => [file.id, file])),
    [logoFiles],
  );

  const openCreate = useCallback(() => {
    openModal({
      id: 'new-brand',
      title: t('new_brand', 'New brand'),
      size: 560,
      center: true,
      children: (close) => (
        <NewBrandDialog
          close={close}
          onCreated={async () => { await refetchBrands(); }}
        />
      ),
    });
  }, [openModal, refetchBrands, t]);

  const handleDelete = useCallback(async (brand: Brand) => {
    if (!(await deleteDialog(t('confirm_delete_brand', 'Delete "{{name}}"?', { name: brand.name, interpolation: { escapeValue: false } })))) return;
    const res = await fetch(`/brands/${brand.id}`, { method: 'DELETE' });
    if (!res.ok) {
      toaster.show(t('delete_failed', 'Failed to delete brand'), 'warning');
      return;
    }
    await refetchBrands();
    toaster.show(t('brand_deleted', 'Brand deleted'), 'success');
  }, [fetch, refetchBrands, t, toaster]);

  const handleSetDefault = useCallback(async (brand: Brand) => {
    const res = await fetch(`/brands/${brand.id}/default`, { method: 'POST' });
    if (!res.ok) {
      toaster.show(t('set_default_failed', 'Failed to set default'), 'warning');
      return;
    }
    await refetchBrands();
    toaster.show(t('default_set', 'Default brand updated'), 'success');
  }, [fetch, refetchBrands, t, toaster]);

  const handleLogoSelect = useCallback(async (item: { fileId?: string; url: string }) => {
    const target = logoTarget;
    if (!target || !item.fileId || logoSavingId) return;
    const selectedId = item.fileId;
    const displayedId = getBrandCardLogoId(target);
    if (selectedId === displayedId) {
      setLogoTarget(null);
      return;
    }

    const existingIds = target.logoFileIds || [];
    const withoutSelected = existingIds.filter((id) => id !== selectedId);
    const nextIds = displayedId
      ? withoutSelected.map((id) => id === displayedId ? selectedId : id)
      : [selectedId, ...withoutSelected];
    const role = target.logoRoles?.find((assignment) => assignment.fileId === displayedId)?.role
      || target.logoRoles?.find((assignment) => assignment.fileId === selectedId)?.role
      || (!displayedId ? 'main' : undefined);
    const nextRoles = (target.logoRoles || []).filter((assignment) =>
      assignment.fileId !== displayedId && assignment.fileId !== selectedId
    );
    if (role) nextRoles.push({ fileId: selectedId, role });

    setLogoSavingId(target.id);
    try {
      const res = await fetch(`/brands/${target.id}`, {
        method: 'PUT',
        body: JSON.stringify({ logoFileIds: withBrandLogoRoles(nextIds, nextRoles) }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { message?: unknown };
        toaster.show(
          typeof body.message === 'string' ? body.message : t('brand_logo_update_failed', 'Failed to update brand logo'),
          'warning',
        );
        return;
      }
      await refetchBrands();
      await refetchLogos();
      toaster.show(t('brand_logo_updated', 'Brand logo updated'), 'success');
    } finally {
      setLogoSavingId(null);
      setLogoTarget(null);
    }
  }, [fetch, logoSavingId, logoTarget, refetchBrands, refetchLogos, t, toaster]);

  const logoPicker = useMediaPicker({
    title: t('brand_logo', 'Brand logo'),
    kinds: ['image'],
    requireFile: true,
    importName: 'brand-logo',
    onSelect: handleLogoSelect,
  });

  const openLogoPicker = (brand: Brand) => {
    if (logoSavingId) return;
    setLogoTarget(brand);
    logoPicker.open();
  };

  return (
    <div className="flex flex-col">
      <div className="mb-[20px] flex flex-col items-start justify-between gap-[16px] sm:flex-row">
        <p className="max-w-[680px] text-[13px] leading-[1.6] text-newTableText">
          {t(
            'brand_studio_description',
            'Keep each brand’s voice, visuals, formats, templates, and knowledge together — then use the same Brand Kit everywhere you create.',
          )}
        </p>
        <div className="flex shrink-0 flex-wrap items-center gap-[8px]">
          <Button secondary onClick={() => router.push('/brands/knowledge')}>
            {t('unassigned_knowledge', 'Unassigned knowledge')}
          </Button>
          {canCreate ? <Button onClick={openCreate}>{t('create_brand', 'Create brand')}</Button> : null}
        </div>
      </div>

      {error && brands?.length ? (
        <div role="alert" className="mb-[16px] flex items-center justify-between gap-[12px] rounded-[12px] border border-newTableBorder bg-newBgColorInner p-[12px] text-[13px] text-dangerText">
          {t('brand_refresh_failed', 'Some brand details could not be refreshed.')}
          <Button secondary onClick={() => refetchBrands()}>{t('try_again', 'Try again')}</Button>
        </div>
      ) : null}

      {isLoading ? (
        <div className={CARD_GRID} role="status" aria-label={t('loading_brands', 'Loading brands')}>
          {Array.from({ length: 6 }, (_, index) => (
            <div key={index} className="aspect-square animate-pulse rounded-[12px] border border-newTableBorder bg-newBgColorInner p-[16px]">
              <div className="h-[64px] w-[64px] rounded-[10px] bg-newTableHeader" />
              <div className="mt-[16px] h-[18px] w-2/3 rounded-[4px] bg-newTableHeader" />
              <div className="mt-[20px] h-[12px] w-full rounded-[4px] bg-newTableHeader" />
              <div className="mt-[10px] h-[12px] w-1/2 rounded-[4px] bg-newTableHeader" />
            </div>
          ))}
        </div>
      ) : error && !brands?.length ? (
        <div role="alert" className="flex flex-col items-start gap-[12px] rounded-[12px] border border-newTableBorder bg-newBgColorInner p-[24px]">
          <span className="text-[14px] text-dangerText">{loadError || t('failed_to_load_brands', 'Failed to load brands')}</span>
          <Button secondary onClick={() => refetchBrands()}>{t('try_again', 'Try again')}</Button>
        </div>
      ) : (
        <>
          {brands?.length === 0 ? (
            <div className="mb-[16px]">
              <EmptyState
                title={t('no_brands_yet_title', 'No brands yet')}
                description={t('no_brands_yet', 'Create your first brand to define your brand voice.')}
                action={canCreate ? <Button onClick={openCreate}>{t('create_first_brand', 'Create your first brand')}</Button> : undefined}
              />
            </div>
          ) : null}
          <div className={CARD_GRID} role="list" aria-label={t('brands', 'Brands')}>
            {brands?.map((brand) => {
              const logoId = getBrandCardLogoId(brand);
              const logo = logoId ? fileById.get(logoId) : undefined;
              const primaryFont = getBrandPrimaryFont(brand);
              const missing = [
                ...(!logoId ? [t('logo_lower', 'logo')] : []),
                ...(!brand.palette?.length ? [t('colors_lower', 'colors')] : []),
                ...(!primaryFont ? [t('font_lower', 'font')] : []),
              ];
              const missingItems = missing.length
                ? new Intl.ListFormat(i18next.resolvedLanguage || 'en', {
                  style: 'long',
                  type: 'conjunction',
                }).format(missing)
                : '';
              const menuItems: KebabMenuItem[] = [
                {
                  label: canUpdate ? t('edit', 'Edit') : t('view', 'View'),
                  onClick: () => router.push(`/brands/${brand.id}/voice`),
                },
                ...(canUpdate && !brand.isDefault ? [{
                  label: t('set_default', 'Set as default'),
                  onClick: () => handleSetDefault(brand),
                }] : []),
                ...(canDelete ? [{
                  label: t('delete', 'Delete'),
                  danger: true,
                  onClick: () => handleDelete(brand),
                }] : []),
              ];
              const logoContent = logo ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={logo.path} alt={t('brand_logo_for', '{{name}} logo', { name: brand.name, interpolation: { escapeValue: false } })} className="h-full w-full object-contain p-[6px]" />
              ) : (
                <span className="text-[22px] font-[600] text-textColor">{getBrandInitials(brand.name)}</span>
              );

              return (
                // Cards size to their content: a fixed square squeezed the font
                // name and the basics link into the rows above when cards were narrow.
                <article
                  key={brand.id}
                  role="listitem"
                  data-brand-id={brand.id}
                  aria-busy={logoSavingId === brand.id || undefined}
                  className="min-w-0 rounded-[12px] border border-newTableBorder bg-newBgColorInner p-[16px] text-textColor"
                >
                  <div className="flex h-full flex-col gap-[8px]">
                    <div className="flex items-start justify-between gap-[8px]">
                      {canUpdate ? (
                        <Button
                          secondary
                          onClick={() => openLogoPicker(brand)}
                          loading={logoSavingId === brand.id}
                          aria-label={t('change_brand_logo', 'Change logo for {{name}}', { name: brand.name, interpolation: { escapeValue: false } })}
                          className="h-[64px]! w-[64px] shrink-0 overflow-hidden p-0!"
                        >
                          {logoContent}
                        </Button>
                      ) : (
                        <div className="flex h-[64px] w-[64px] shrink-0 items-center justify-center overflow-hidden rounded-[8px] border border-newTableBorder bg-newBgColor">
                          {logoContent}
                        </div>
                      )}
                      <KebabMenu
                        items={menuItems}
                        ariaLabel={t('brand_actions', 'Actions for {{name}}', { name: brand.name, interpolation: { escapeValue: false } })}
                        size={32}
                      />
                    </div>
                    <div className="min-w-0">
                      <div className="flex min-w-0 items-center gap-[6px]">
                        <Link href={`/brands/${brand.id}/voice`} className="min-w-0 flex-1 truncate rounded-[2px] text-[18px] font-[600] outline-hidden focus-visible:ring-2 focus-visible:ring-btnPrimary/40">
                          {brand.name}
                        </Link>
                      </div>
                      <div className="mt-[5px] flex flex-wrap gap-[5px]">
                        {brand.isDefault ? <span className="rounded-[4px] bg-btnPrimary/10 px-[6px] py-[2px] text-[11px] text-btnPrimaryAccent">{t('default', 'Default')}</span> : null}
                        {!brand.enabled ? <span className="rounded-[4px] bg-dangerText/10 px-[6px] py-[2px] text-[11px] text-dangerText">{t('disabled', 'Disabled')}</span> : null}
                      </div>
                    </div>
                    <div className="flex min-h-[24px] items-center gap-[6px]">
                      {brand.palette?.length ? brand.palette.slice(0, 6).map((color, index) => (
                        <span
                          key={`${color}-${index}`}
                          role="img"
                          aria-label={color}
                          title={color}
                          className="h-[22px] w-[22px] shrink-0 rounded-[6px] border border-newTableBorder"
                          style={{ backgroundColor: color }}
                        />
                      )) : <span className="text-[12px] text-newTableText">{t('no_colors_yet', 'No colors yet')}</span>}
                      {(brand.palette?.length || 0) > 6 ? <span className="text-[11px] text-newTableText">+{brand.palette!.length - 6}</span> : null}
                    </div>
                    <div className="truncate text-[12px] text-newTableText" style={primaryFont ? { fontFamily: `"${primaryFont}"` } : undefined}>
                      {primaryFont || t('no_font_selected', 'No font selected')}
                    </div>
                    <div className="grid grid-cols-2 gap-x-[12px] gap-y-[5px] border-t border-newTableBorder pt-[8px] text-[12px]">
                      {[
                        [t('assets_lower', 'assets'), brand.assets?.filter((asset) => asset.kind !== 'sticker').length || 0],
                        [t('fonts_lower', 'fonts'), getBrandFontCount(brand)],
                        [t('formats_lower', 'formats'), brand.preferredFormats?.length || 0],
                        [t('templates_lower', 'templates'), brand.templateCount || 0],
                      ].map(([label, value]) => (
                        <div key={label} className="flex items-center justify-between gap-[6px]">
                          <span className="text-newTableText">{label}</span>
                          <span className="font-[600]">{value}</span>
                        </div>
                      ))}
                    </div>
                    {missing.length ? (
                      <Link href={`/brands/${brand.id}/kit`} className="mt-auto line-clamp-2 rounded-[2px] text-[12px] leading-[1.45] text-btnPrimaryAccent outline-hidden focus-visible:ring-2 focus-visible:ring-btnPrimary/40">
                        {t('complete_brand_basics', 'Add {{items}} to complete the basics', { items: missingItems, interpolation: { escapeValue: false } })}
                      </Link>
                    ) : null}
                  </div>
                </article>
              );
            })}
            {/* With no brands the empty state above already offers "Create your first brand". */}
            {canCreate && brands?.length ? (
              <div role="listitem" className="min-w-0">
                <Button
                  secondary
                  onClick={openCreate}
                  className="h-full! min-h-[160px] w-full border-dashed text-[16px]"
                >
                  {t('new_brand_card', '+ New brand')}
                </Button>
              </div>
            ) : null}
          </div>
        </>
      )}
      {logoPicker.element}
    </div>
  );
};
