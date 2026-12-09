'use client';

import React, { useCallback, useMemo, useState } from 'react';
import useSWR from 'swr';
import clsx from 'clsx';
import { useClickOutside } from '@mantine/hooks';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';
import { useUser } from '@postmill-ai/frontend/components/layout/user.context';
import { createFetchError } from '@postmill-ai/frontend/components/settings/shared/fetch-error';
import type { FetchError } from '@postmill-ai/frontend/components/settings/shared/fetch-error';
import { DropdownArrowIcon } from '@postmill-ai/frontend/components/ui/icons';

interface Brand {
  id: string;
  name: string;
  isDefault: boolean;
  enabled: boolean;
}

// Fetches the same GET /brands resource as the Brand Studio hook
// (settings/brand/use-brands.ts) but stays local to the composer bundle. Keep in
// sync with it: the cache key is org-scoped and non-OK responses throw a Pattern C
// fetch error instead of resolving to an empty list.
const useBrands = () => {
  const fetch = useFetch();
  const user = useUser();
  const load = useCallback(async () => {
    const res = await fetch('/brands');
    if (!res.ok) {
      // Keep the status so the render site can tell "no access" (403) apart
      // from a genuine load failure.
      throw createFetchError(
        'failed_to_load_brands',
        'Failed to load brands',
        res.status
      );
    }
    return res.json();
  }, [fetch]);
  return useSWR<Brand[]>(user?.orgId ? `brands-list-${user.orgId}` : null, load, {
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    revalidateIfStale: false,
  });
};

// Matches the composer's other selectors (RepeatComponent / TagsComponent): a
// bordered pill with an icon + label + dropdown arrow, and a menu-shadow popover.
//
// `openDirection` exists because the pill moved from the footer (where a menu
// must open upward or it falls off the bottom) to the toolbar row at the top of
// the compose column, where it must open downward.
export const BrandPicker = ({
  openDirection = 'up',
}: {
  openDirection?: 'up' | 'down';
}) => {
  const t = useT();
  const { data: brands, error, isLoading, mutate: refetchBrands } = useBrands();
  // Pattern C fetch error: translate by messageKey when present, else show the raw message.
  const fetchError = error as FetchError | undefined;
  const loadError = fetchError?.messageKey
    ? t(fetchError.messageKey, fetchError.message)
    : fetchError?.message;
  const brandId = useLaunchStore((state) => state.brandId);
  const setBrandId = useLaunchStore((state) => state.setBrandId);
  const [isOpen, setIsOpen] = useState(false);

  const ref = useClickOutside(() => {
    if (!isOpen) return;
    setIsOpen(false);
  });

  const selectedBrand = useMemo(
    () => brands?.find((b) => b.id === brandId),
    [brands, brandId]
  );

  if (isLoading) return null;

  // A 403 means this member's role cannot read brands at all (GET /brands is
  // behind brands:read). That is not a load failure to retry — hide the picker
  // as before, matching someone with no access. Every other failure stays
  // visible and retryable.
  if (fetchError?.status === 403) return null;

  // A failed load must not look like an empty brand inventory: show the pill in
  // a failure state and retry on click, instead of disappearing silently.
  if (loadError && !brands?.length) {
    return (
      <div
        className="border rounded-[8px] justify-center flex items-center relative min-w-0 h-[36px] lg:h-[44px] text-[13px] lg:text-[15px] font-[600] select-none border-(--negative,#f97066)"
        title={loadError}
      >
        <button
          type="button"
          onClick={() => refetchBrands()}
          className="px-[12px] lg:px-[16px] justify-center flex gap-[8px] items-center h-full select-none flex-1 cursor-pointer bg-transparent border-none text-(--negative,#f97066)"
        >
          <div>
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4-7 4V4a1 1 0 0 1 1-1Z" />
            </svg>
          </div>
          <div className="max-w-[160px] truncate whitespace-nowrap">
            {t('failed_to_load_brands', 'Failed to load brands')}
          </div>
          <div>
            <DropdownArrowIcon rotated={false} />
          </div>
        </button>
      </div>
    );
  }

  if (!brands?.length) return null;

  const select = (id: string | null) => {
    setBrandId(id);
    setIsOpen(false);
  };

  return (
    <div
      ref={ref}
      className={clsx(
        'border rounded-[8px] justify-center flex items-center relative min-w-0 h-[36px] lg:h-[44px] text-[13px] lg:text-[15px] font-[600] select-none',
        isOpen ? 'border-[#2B5CD3]' : 'border-newTextColor/10'
      )}
    >
      <button
        type="button"
        onClick={() => setIsOpen(!isOpen)}
        className="px-[12px] lg:px-[16px] justify-center flex gap-[8px] items-center h-full select-none flex-1 cursor-pointer bg-transparent border-none text-textColor"
      >
        <div>
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4-7 4V4a1 1 0 0 1 1-1Z" />
          </svg>
        </div>
        <div className="max-w-[160px] truncate whitespace-nowrap">
          {selectedBrand
            ? selectedBrand.isDefault
              ? t('brand_name_default', '{{name}} (Default)', {
                  name: selectedBrand.name,
                })
              : selectedBrand.name
            : t('brand', 'Brand')}
        </div>
        <div>
          <DropdownArrowIcon rotated={isOpen} />
        </div>
      </button>
      {isOpen && (
        <ul
          className={clsx(
            'z-300 absolute start-0 w-[240px] bg-newBgColorInner p-[12px] menu-shadow flex flex-col list-none m-0',
            openDirection === 'down'
              ? 'top-full translate-y-[10px]'
              : 'bottom-full translate-y-[-10px]'
          )}
        >
          <li className="m-0 p-0">
            <button
              type="button"
              onClick={() => select(null)}
              className={clsx(
                'w-full text-left h-[40px] py-[8px] px-[20px] mx-[-12px] hover:bg-newBgColor cursor-pointer flex items-center bg-transparent border-none text-textColor',
                !brandId && 'text-btnPrimaryAccent'
              )}
            >
              {t('no_brand', 'No Brand')}
            </button>
          </li>
          {brands.map((brand) => (
            <li key={brand.id} className="m-0 p-0">
              <button
                type="button"
                onClick={() => select(brand.id)}
                className={clsx(
                  'w-full text-left h-[40px] py-[8px] px-[20px] mx-[-12px] hover:bg-newBgColor cursor-pointer flex items-center bg-transparent border-none text-textColor',
                  brandId === brand.id && 'text-btnPrimaryAccent'
                )}
              >
                <span className="truncate">
                  {brand.isDefault
                    ? t('brand_name_default', '{{name}} (Default)', {
                        name: brand.name,
                      })
                    : brand.name}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};
