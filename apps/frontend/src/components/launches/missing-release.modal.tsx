'use client';

import React, { FC, useCallback, useState } from 'react';
import useSWR from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { LoadingComponent } from '@postmill-ai/frontend/components/layout/loading';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { Button } from '@postmill-ai/react/form/button';

export const MissingReleaseModal: FC<{
  postId: string;
  onSuccess: () => void;
  onShowStatistics?: (postId: string) => void;
}> = ({ postId, onSuccess, onShowStatistics }) => {
  const t = useT();
  const fetch = useFetch();
  const modal = useModals();
  const toaster = useToaster();
  const [selected, setSelected] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const loadMissingContent = useCallback(async () => {
    let res: Response;
    try {
      res = await fetch(`/posts/${postId}/missing`);
    } catch {
      throw new Error(t('failed_to_load_data', 'Failed to load data'));
    }
    if (!res.ok) {
      // The shared fetch resolves on 4xx/5xx — surface the failure instead of
      // treating an error body as the list of missing content.
      const body = await res.json().catch(() => null);
      throw new Error(
        body?.message || t('failed_to_load_data', 'Failed to load data')
      );
    }
    try {
      return await res.json();
    } catch {
      throw new Error(t('failed_to_load_data', 'Failed to load data'));
    }
  }, [postId, fetch, t]);

  const { data, isLoading, error } = useSWR(
    `/posts/${postId}/missing`,
    loadMissingContent
  );

  const handleSave = useCallback(async () => {
    if (!selected || saving) return;
    setSaving(true);
    let res: Response;
    try {
      res = await fetch(`/posts/${postId}/release-id`, {
        method: 'PUT',
        body: JSON.stringify({ releaseId: selected }),
      });
    } catch {
      toaster.show(
        t('release_id_update_failed', 'Failed to connect post'),
        'warning'
      );
      setSaving(false);
      return;
    }
    if (!res.ok) {
      // The shared fetch resolves on 4xx/5xx — only treat a confirmed save as
      // success, and surface the server message while keeping the dialog open.
      toaster.show(
        (await res.json().catch(() => null))?.message ||
          t('release_id_update_failed', 'Failed to connect post'),
        'warning'
      );
      setSaving(false);
      return;
    }
    onSuccess();
    modal.closeAll();
    onShowStatistics?.(postId);
  }, [
    selected,
    saving,
    postId,
    fetch,
    toaster,
    t,
    onSuccess,
    modal,
    onShowStatistics,
  ]);

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-[40px]">
        <LoadingComponent />
      </div>
    );
  }

  if (error) {
    return (
      <div className="text-center text-textColor py-[20px]">
        {error?.message || t('failed_to_load_data', 'Failed to load data')}
      </div>
    );
  }

  if (!data || data.length === 0) {
    return (
      <div className="text-center text-textColor py-[20px]">
        {t(
          'no_missing_content',
          'No content found from this provider. The provider may not support this feature.'
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-[16px]">
      <div className="text-[14px] text-textColor/70">
        {t(
          'select_matching_content',
          'Select the content that matches this post:'
        )}
      </div>
      <div className="grid grid-cols-3 sm:grid-cols-4 lg:grid-cols-5 gap-[10px] max-h-[400px] overflow-y-auto scrollbar scrollbar-thumb-fifth scrollbar-track-newBgColor p-[4px]">
        {data.map((item: { id: string; url: string }) => (
          <div
            key={item.id}
            onClick={() => setSelected(item.id)}
            className={`cursor-pointer rounded-[8px] overflow-hidden border-2 transition-all ${
              selected === item.id
                ? 'border-[#2B5CD3] scale-[1.02]'
                : 'border-transparent hover:border-textColor/20'
            }`}
          >
            {/* eslint-disable-next-line @next/next/no-img-element -- external media thumbnail */}
            <img
              src={item.url}
              alt={item.id}
              className="w-full aspect-square object-cover"
            />
          </div>
        ))}
      </div>
      <div className="flex justify-end gap-[10px] pt-[8px] border-t border-newTableBorder">
        <Button
          type="button"
          onClick={() => modal.closeAll()}
          className="bg-transparent border border-newTableBorder text-textColor"
        >
          {t('cancel', 'Cancel')}
        </Button>
        <Button
          type="button"
          onClick={handleSave}
          disabled={!selected || saving}
          loading={saving}
        >
          {t('connect_post', 'Connect Post')}
        </Button>
      </div>
    </div>
  );
};
