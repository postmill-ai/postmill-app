'use client';

import React, { useEffect, useMemo, useState } from 'react';
import dayjs from 'dayjs';
import { Button } from '@postmill-ai/react/form/button';
import { Checkbox } from '@postmill-ai/react/form/checkbox';
import { Input } from '@postmill-ai/react/form/input';
import { Select } from '@postmill-ai/react/form/select';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useDecisionModal } from '@postmill-ai/frontend/components/layout/new-modal';
import { useBrands } from '@postmill-ai/frontend/components/settings/brand/use-brands';
import {
  calendarShareTargetQuery,
  clientCalendarShareUrl,
  formatCalendarShareDate,
  useCalendarShare,
  type CalendarShareScope,
} from './calendar-sharing';

export const CalendarShareDialog = ({
  campaigns,
}: {
  campaigns: { id: string; name: string; color: string | null }[];
}) => {
  const t = useT();
  const fetch = useFetch();
  const toaster = useToaster();
  const decision = useDecisionModal();
  const { data: brands } = useBrands();
  const [scope, setScope] = useState<CalendarShareScope>('ALL');
  const [targetId, setTargetId] = useState('');
  const [defaultExpiry] = useState(() => dayjs().add(7, 'day').format('YYYY-MM-DD'));
  const [expiryDate, setExpiryDate] = useState(defaultExpiry);
  const [approvalsEnabled, setApprovalsEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [actionError, setActionError] = useState('');
  const targetOptions = useMemo(() => scope === 'CAMPAIGN' ? campaigns : scope === 'BRAND' ? brands || [] : [], [
    scope,
    campaigns,
    brands,
  ]);
  const query = useMemo(() => calendarShareTargetQuery(
    scope,
    scope === 'CAMPAIGN' ? targetId : undefined,
    scope === 'BRAND' ? targetId : undefined,
  ), [scope, targetId]);
  const validTarget = scope === 'ALL' || !!targetId;
  const { data: share, error, isLoading, mutate } = useCalendarShare(validTarget ? query : null);
  const clientUrl = share ? clientCalendarShareUrl(share.token, window.location.origin) : '';

  useEffect(() => {
    if (share === undefined) return;
    setApprovalsEnabled(share?.approvalsEnabled ?? false);
    setExpiryDate(share ? dayjs(share.expiresAt).format('YYYY-MM-DD') : defaultExpiry);
    setCopied(false);
    setActionError('');
  }, [share, defaultExpiry]);

  const changeScope = (next: CalendarShareScope) => {
    setScope(next);
    setTargetId('');
    setActionError('');
  };

  const copy = async () => {
    await navigator.clipboard.writeText(clientUrl);
    setCopied(true);
    toaster.show(t('calendar_link_copied', 'Client link copied'), 'success');
  };

  const save = async () => {
    setActionError('');
    const expiry = dayjs(expiryDate).endOf('day');
    if (!expiry.isValid() || !expiry.isAfter(dayjs())) {
      setActionError(t('calendar_share_expiry_future', 'Choose a future expiry date.'));
      return;
    }
    setBusy(true);
    try {
      const response = await fetch(`/calendar-share?${query}`, {
        method: 'PUT',
        body: JSON.stringify({
          scope,
          ...(scope === 'CAMPAIGN' ? { campaignId: targetId } : {}),
          ...(scope === 'BRAND' ? { brandId: targetId } : {}),
          enabled: true,
          approvalsEnabled,
          expiresAt: expiry.toISOString(),
        }),
      });
      if (!response.ok) throw new Error('Save failed');
      await mutate(await response.json(), { revalidate: false });
      toaster.show(t('calendar_share_saved', 'Client sharing settings saved'), 'success');
    } catch {
      setActionError(t('calendar_share_save_failed', 'Could not save client sharing settings.'));
    } finally {
      setBusy(false);
    }
  };

  const disable = async () => {
    const confirmed = await decision.open({
      title: t('disable_client_link', 'Disable client link'),
      description: t('disable_client_link_confirm', 'Anyone using this link will immediately lose access.'),
      approveLabel: t('disable_link', 'Disable link'),
    });
    if (!confirmed) return;
    setBusy(true);
    setActionError('');
    try {
      const response = await fetch(`/calendar-share?${query}`, { method: 'DELETE' });
      if (!response.ok) throw new Error('Disable failed');
      await mutate(await response.json(), { revalidate: false });
      toaster.show(t('calendar_link_disabled', 'Client link disabled'), 'success');
    } catch {
      setActionError(t('calendar_share_save_failed', 'Could not save client sharing settings.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-[20px]">
      <p className="text-[13px] text-newTableText">
        {t('calendar_share_hint', 'Anyone with the link can view this calendar without an account. Approvals are optional.')}
      </p>
      <Select
        name="calendarShareScope"
        label={t('share_scope', 'What to share')}
        aria-label={t('share_scope', 'What to share')}
        disableForm
        hideErrors
        value={scope}
        onChange={(event) => changeScope(event.target.value as CalendarShareScope)}
      >
        <option value="ALL">{t('all_posts', 'All posts')}</option>
        <option value="CAMPAIGN">{t('one_campaign', 'One campaign')}</option>
        <option value="BRAND">{t('one_brand', 'One brand')}</option>
      </Select>
      {scope !== 'ALL' && (
        <Select
          name="calendarShareTarget"
          label={scope === 'CAMPAIGN' ? t('campaign', 'Campaign') : t('brand', 'Brand')}
          aria-label={scope === 'CAMPAIGN' ? t('campaign', 'Campaign') : t('brand', 'Brand')}
          disableForm
          hideErrors
          value={targetId}
          onChange={(event) => setTargetId(event.target.value)}
        >
          <option value="">{t('select_option', 'Select an option')}</option>
          {targetOptions.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </Select>
      )}
      {validTarget && isLoading && <p className="text-[12px] text-newTableText">{t('loading_ellipsis', 'Loading…')}</p>}
      {validTarget && error && (
        <p className="text-[12px] text-dangerText" role="alert">
          {t('calendar_share_settings_unavailable', 'Client sharing is unavailable for your plan or role.')}
        </p>
      )}
      {validTarget && !isLoading && !error && (
        <>
          {share?.enabled && (
            <div className="flex items-start gap-[8px]">
              <div className="min-w-0 flex-1">
                <Input
                  name="calendarClientLink"
                  label={t('client_link', 'Client link')}
                  aria-label={t('client_link', 'Client link')}
                  readOnly
                  disableForm
                  removeError
                  value={clientUrl}
                  onFocus={(event) => event.currentTarget.select()}
                  className="bg-newBgColor"
                />
              </div>
              <Button className="mt-[25px]" onClick={copy}>
                {copied ? t('copied', 'Copied') : t('copy_link', 'Copy link')}
              </Button>
            </div>
          )}
          <Input
            name="calendarShareExpiry"
            type="date"
            label={t('expiry_date', 'Expiry date')}
            aria-label={t('expiry_date', 'Expiry date')}
            disableForm
            removeError
            value={expiryDate}
            min={dayjs().add(1, 'day').format('YYYY-MM-DD')}
            max={dayjs().add(364, 'day').format('YYYY-MM-DD')}
            onChange={(event) => setExpiryDate(event.target.value)}
          />
          <Checkbox
            name="calendarApprovalsEnabled"
            disableForm
            checked={approvalsEnabled}
            label={t('allow_client_approvals', 'Allow clients to approve or request changes on posts in review')}
            onChange={(event) => setApprovalsEnabled(event.target.value)}
          />
          {share && (
            <p className="text-[12px] text-newTableText">
              {t('calendar_share_expires_on', 'Link expires {{date}}.', { date: formatCalendarShareDate(share.expiresAt) })}
            </p>
          )}
          {actionError && <p className="text-[12px] text-dangerText" role="alert">{actionError}</p>}
          <div className="flex flex-wrap gap-[8px]">
            <Button loading={busy} disabled={!validTarget} onClick={save}>
              {share?.enabled ? t('save_settings', 'Save settings') : t('enable_client_link', 'Enable client link')}
            </Button>
            {share?.enabled && (
              <Button secondary loading={busy} onClick={disable}>{t('disable_link', 'Disable link')}</Button>
            )}
          </div>
        </>
      )}
    </div>
  );
};
