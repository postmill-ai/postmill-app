'use client';

import { FC, useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { Button } from '@postmill-ai/react/form/button';

export const CopyCampaignModal: FC<{ campaignId: string; name: string; onDone: () => void }> = ({
  campaignId,
  name,
  onDone,
}) => {
  const fetch = useFetch();
  const t = useT();
  const toast = useToaster();
  const router = useRouter();
  const modals = useModals();

  const [copyName, setCopyName] = useState(`${name} (Copy)`);
  const [shiftDates, setShiftDates] = useState(false);
  const [resetSchedule, setResetSchedule] = useState(false);
  const [loading, setLoading] = useState(false);
  const copyNameInputRef = useRef<HTMLInputElement>(null);
  const copyingRef = useRef(false);

  useEffect(() => {
    copyNameInputRef.current?.focus();
  }, []);

  const copy = useCallback(async () => {
    if (copyingRef.current) return;
    copyingRef.current = true;
    setLoading(true);
    try {
      let res: Response;
      try {
        res = await fetch(`/campaigns/${campaignId}/copy`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: copyName.trim() || undefined,
            shiftDates,
            resetSchedule,
          }),
        });
      } catch {
        // Network failures (offline, DNS, connection reset) reject the fetch and
        // would otherwise leave the modal in a permanent pending state. Treat
        // them like any other failed response and let the user retry in place.
        toast.show(t('failed_to_copy_campaign', 'Failed to copy campaign'), 'warning');
        return;
      }

      if (!res.ok) {
        toast.show(t('failed_to_copy_campaign', 'Failed to copy campaign'), 'warning');
        return;
      }

      // The server has already created the campaign and cloned its drafts before
      // responding, so a 2xx is a completed copy even when the body cannot be
      // read (connection reset, truncated or non-JSON body). Fall back to the
      // campaigns list when there is no new id instead of reporting a failure and
      // inviting a duplicate retry.
      let copiedId: string | undefined;
      let draftsCopiedWithoutMedia = 0;
      let draftsFailedToCopy = 0;
      try {
        const data = await res.json();
        copiedId = typeof data?.id === 'string' && data.id ? data.id : undefined;
        draftsCopiedWithoutMedia = Number(data?.draftsCopiedWithoutMedia) || 0;
        draftsFailedToCopy = Number(data?.draftsFailedToCopy) || 0;
      } catch {
        copiedId = undefined;
      }

      toast.show(t('campaign_copied', 'Campaign copied'), 'success');
      const warnings: string[] = [];
      if (draftsFailedToCopy > 0) {
        warnings.push(
          t(
            'campaign_copy_failed_drafts',
            '{{count}} drafts could not be copied',
            { count: draftsFailedToCopy }
          )
        );
      }
      if (draftsCopiedWithoutMedia > 0) {
        warnings.push(
          t(
            'campaign_copy_missing_media',
            '{{count}} drafts were copied without images that no longer exist',
            { count: draftsCopiedWithoutMedia }
          )
        );
      }
      if (warnings.length) {
        toast.show(warnings.join('. '), 'warning');
      }
      onDone();
      modals.closeAll();
      router.push(copiedId ? `/campaigns/${copiedId}` : '/campaigns');
    } finally {
      copyingRef.current = false;
      setLoading(false);
    }
  }, [campaignId, copyName, fetch, modals, onDone, resetSchedule, router, shiftDates, t, toast]);

  return (
    <div className="flex flex-col gap-[16px] p-[16px] min-w-[400px]">
      <div className="flex flex-col gap-[4px]">
        <label className="text-[12px] text-newTableText">
          {t('copy_name', 'Copy name')}
        </label>
        <input
          ref={copyNameInputRef}
          type="text"
          value={copyName}
          onChange={(e) => setCopyName(e.target.value)}
          className="px-[12px] py-[8px] bg-newBgColor border border-newTableBorder rounded-[8px] text-[14px] outline-hidden"
          placeholder={t('campaign_name_placeholder', 'Campaign name')}
        />
      </div>

      <label className="flex items-center gap-[8px] text-[13px] text-textColor cursor-pointer">
        <input
          type="checkbox"
          checked={shiftDates}
          onChange={(e) => setShiftDates(e.target.checked)}
          className="w-[16px] h-[16px] rounded-[4px] accent-btnPrimary cursor-pointer"
        />
        {t('shift_dates', 'Shift dates by 1 month')}
      </label>

      <label className="flex items-center gap-[8px] text-[13px] text-textColor cursor-pointer">
        <input
          type="checkbox"
          checked={resetSchedule}
          onChange={(e) => setResetSchedule(e.target.checked)}
          className="w-[16px] h-[16px] rounded-[4px] accent-btnPrimary cursor-pointer"
        />
        {t('reset_schedule', 'Reset schedule to now')}
      </label>

      <div className="flex gap-[8px] justify-end mt-[8px]">
        <Button type="button" secondary onClick={onDone}>
          {t('cancel', 'Cancel')}
        </Button>
        <Button
          type="button"
          onClick={copy}
          loading={loading}
          disabled={!copyName.trim() || loading}
        >
          {t('copy_campaign', 'Copy Campaign')}
        </Button>
      </div>
    </div>
  );
};
