'use client';

import { FC, useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { Button } from '@postmill-ai/react/form/button';

// `crypto.randomUUID` only exists in a secure context (https or localhost); fall
// back so copy never crashes on a plain-http dev origin. An idempotency key needs
// uniqueness, not cryptographic strength.
function makeIdempotencyKey(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    /* fall through to the non-crypto fallback */
  }
  return `copy-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

const RETRY_DELAY_MS = 500;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
  const inFlightRef = useRef(false);
  // One key per modal mount. A retry after an ambiguous failure (the POST committed
  // but the response was lost) re-sends the SAME key, so the server returns the
  // campaign it already created instead of copying it again.
  const idempotencyKey = useRef(makeIdempotencyKey()).current;

  useEffect(() => {
    copyNameInputRef.current?.focus();
  }, []);

  const requestCopy = useCallback(
    () =>
      fetch(`/campaigns/${campaignId}/copy`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({
          name: copyName.trim() || undefined,
          shiftDates,
          resetSchedule,
        }),
      }),
    [campaignId, copyName, fetch, idempotencyKey, resetSchedule, shiftDates]
  );

  // A rejected fetch (response lost after commit) or a 5xx may mean the copy
  // actually completed. Retry once with the same idempotency key: the server
  // replays the finished copy, so this can never create a second campaign. A 4xx
  // is definitive and returned to the caller unchanged.
  //
  // A second ambiguous outcome (another rejected fetch or 5xx, or the 409 the
  // server returns for an interrupted same-key copy) is reported as unconfirmed:
  // the copy may exist and must not be presented as a definitive failure.
  const requestCopyWithRetry = useCallback(async (): Promise<
    { kind: 'response'; res: Response } | { kind: 'unconfirmed' }
  > => {
    const ambiguous = (res: Response) =>
      !res.ok && (res.status >= 500 || res.status === 409);

    let first: Response | undefined;
    try {
      first = await requestCopy();
    } catch {
      first = undefined;
    }

    if (first && (first.ok || first.status < 500)) {
      return ambiguous(first) ? { kind: 'unconfirmed' } : { kind: 'response', res: first };
    }

    await wait(RETRY_DELAY_MS);
    try {
      const second = await requestCopy();
      return ambiguous(second)
        ? { kind: 'unconfirmed' }
        : { kind: 'response', res: second };
    } catch {
      return { kind: 'unconfirmed' };
    }
  }, [requestCopy]);

  const showUnconfirmed = useCallback(() => {
    toast.show(
      t(
        'copy_campaign_unconfirmed',
        "We couldn't confirm the copy. If it completed, you can find it in your campaigns list."
      ),
      'warning',
      '/campaigns',
      t('view_campaigns', 'View campaigns')
    );
  }, [t, toast]);

  const copy = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setLoading(true);
    try {
      const outcome = await requestCopyWithRetry();
      if (outcome.kind === 'unconfirmed') {
        // Still no confirmed result after a same-key retry: the copy may or may
        // not have committed, so point the user at the list rather than claim
        // failure.
        showUnconfirmed();
        return;
      }

      const { res } = outcome;
      if (!res.ok) {
        toast.show(t('failed_to_copy_campaign', 'Failed to copy campaign'), 'warning');
        return;
      }

      // A 2xx means the server already committed the copy, so a body that cannot
      // be read (connection reset, truncated/non-JSON) is still a completed copy.
      // Fall back to the campaigns list when there is no id to deep-link to.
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
      inFlightRef.current = false;
      setLoading(false);
    }
  }, [modals, onDone, requestCopyWithRetry, router, showUnconfirmed, t, toast]);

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
