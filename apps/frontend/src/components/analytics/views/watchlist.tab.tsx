'use client';

import { FC, useCallback, useMemo, useRef, useState } from 'react';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import useSWR, { mutate } from 'swr';
import { TabSkeleton, ErrorState, EmptyState } from '../kit/states';
import { LineChart } from '../charts/line.chart';
import { useWatchlistSeries } from '../hooks/useWatchlistSeries';
import { CHART_PALETTE } from '../kit/palette';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { EmptyStateAction } from '@postmill-ai/frontend/components/ui/empty-state-action';
import { UserIcon } from '@postmill-ai/frontend/components/ui/icons';
import { ChannelIdentity } from '@postmill-ai/frontend/components/shared/channel-identity';
import { createFetchError } from '../utils';

interface WatchedAccount {
  id: string;
  provider: string;
  providerName?: string;
  handle: string;
  displayName: string | null;
  enabled: boolean;
  lastError: string | null;
  createdAt: string;
  metrics: { id: string; metric: string; value: number; capturedAt: string }[];
}

// One hook per resource (repo SWR convention) — the org's watched accounts.
const useWatchlist = () => {
  const fetch = useFetch();
  return useSWR<WatchedAccount[]>('/public/v1/analytics/watchlist', async (url: string) => {
    const res = await fetch(url);
    if (!res.ok) throw createFetchError('watchlist_error', 'Failed to load watchlist');
    return res.json();
  });
};

// 6.3 — competitor overlay: your channels' metric vs a watched account's, own
// solid + watched dashed (kit palette). Empty series → EmptyState.
const WatchlistGrowthChart: FC<{ id: string; name: string; from: string; to: string }> = ({
  id,
  name,
  from,
  to,
}) => {
  const t = useT();
  const { data, error, isLoading, mutate } = useWatchlistSeries(id, 'followers', from, to);

  const own = useMemo(() => data?.own || [], [data]);
  // The watched account's history is unbounded; plot only the active range so
  // both lines cover the same days.
  const watched = useMemo(
    () => (data?.watched?.series || []).filter((point) => point.date >= from && point.date <= to),
    [data, from, to]
  );

  if (isLoading) return <TabSkeleton variant="chart" />;

  if (error) {
    return (
      <ErrorState
        title={t('watchlist_series_fetch_failed', 'Failed to load watchlist series')}
        onRetry={() => mutate()}
      />
    );
  }

  if (!own.length && !watched.length) {
    return (
      <EmptyState
        title={t('watchlist_series_empty_title', 'No growth data yet')}
        description={t(
          'watchlist_series_empty_desc',
          'Follower snapshots for this account will appear after the next collection.'
        )}
      />
    );
  }

  return (
    <div className="bg-newTableHeader border border-newTableBorder rounded-[12px] p-[16px]">
      <div className="flex items-center justify-between mb-[8px]">
        <h4 className="text-[13px] font-medium text-newTableText">
          {t('watchlist_followers_vs', 'Followers — you vs {{name}}', { name })}
        </h4>
        <div className="flex items-center gap-[12px] text-[11px] text-newTableText">
          <span className="flex items-center gap-[4px]">
            <span className="inline-block w-[12px] h-0 border-t-2" style={{ borderColor: CHART_PALETTE[0] }} />
            {t('watchlist_you', 'You')}
          </span>
          <span className="flex items-center gap-[4px]">
            <span className="inline-block w-[12px] h-0 border-t-2 border-dashed" style={{ borderColor: CHART_PALETTE[3] }} />
            {name}
          </span>
        </div>
      </div>
      <div className="w-full aspect-16/9 max-h-[320px]">
        <LineChart
          series={own}
          comparisonSeries={watched}
          seriesLabel={t('watchlist_you', 'You')}
          comparisonLabel={name}
          color={CHART_PALETTE[0]}
          comparisonColor={CHART_PALETTE[3]}
          height={280}
        />
      </div>
    </div>
  );
};

interface WatchlistTabProps {
  from: string;
  to: string;
}

export const WatchlistTab: FC<WatchlistTabProps> = ({ from, to }) => {
  const t = useT();
  const fetch = useFetch();
  const toaster = useToaster();
  const permissions = usePermissions();
  const canUpdate = !permissions.isResolved || permissions.hasPermission('analytics', 'update');
  const handleInputRef = useRef<HTMLInputElement>(null);
  const [provider, setProvider] = useState('x');
  const [handle, setHandle] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [growthAccount, setGrowthAccount] = useState<{ id: string; name: string } | null>(null);

  const { data: accounts, error } = useWatchlist();
  const accountList = accounts === undefined
    ? undefined
    : Array.isArray(accounts)
      ? accounts
      : [];

  const addAccount = useCallback(async () => {
    if (!canUpdate || !handle.trim()) return;
    const res = await fetch('/public/v1/analytics/watchlist', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider,
        handle: handle.trim(),
        displayName: displayName.trim() || undefined,
      }),
    });
    if (!res.ok) {
      // Keep the form state so the user can retry.
      toaster.show(t('watchlist_add_failed', 'Failed to add account'), 'warning');
      return;
    }
    setHandle('');
    setDisplayName('');
    mutate('/public/v1/analytics/watchlist');
  }, [provider, handle, displayName, fetch, toaster, t, canUpdate]);

  const toggleEnabled = useCallback(
    async (id: string, enabled: boolean) => {
      if (!canUpdate) return;
      const res = await fetch(`/public/v1/analytics/watchlist/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !enabled }),
      });
      if (!res.ok) {
        toaster.show(t('watchlist_update_failed', 'Failed to update account'), 'warning');
        return;
      }
      mutate('/public/v1/analytics/watchlist');
    },
    [fetch, toaster, t, canUpdate],
  );

  const removeAccount = useCallback(
    async (id: string) => {
      if (!canUpdate) return;
      const res = await fetch(`/public/v1/analytics/watchlist/${id}`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        toaster.show(t('watchlist_remove_failed', 'Failed to remove account'), 'warning');
        return;
      }
      mutate('/public/v1/analytics/watchlist');
    },
    [fetch, toaster, t, canUpdate],
  );

  return (
    <div className="flex flex-col gap-[16px]">
      <h3 className="text-[16px] font-semibold">
        {t('watchlist', 'Watchlist')}
      </h3>
      <p className="text-[13px] text-newTableText">
        {t(
          'watchlist_desc',
          'Track public accounts and pages from supported platforms.',
        )}
      </p>

      {canUpdate && (
      <div className="flex gap-[8px] items-end mobile:flex-col mobile:items-stretch">
        <div className="flex flex-col gap-[4px]">
          <label className="text-[12px] text-newTableText">
            {t('provider', 'Provider')}
          </label>
          <select
            value={provider}
            onChange={(e) => setProvider(e.target.value)}
            className="px-[12px] py-[8px] bg-newBgColor border border-newTableBorder rounded-[8px] text-[14px] outline-hidden"
          >
            <option value="x">X</option>
            <option value="instagram">Instagram</option>
            <option value="tiktok">TikTok</option>
            <option value="youtube">YouTube</option>
          </select>
        </div>
        <div className="flex flex-col gap-[4px]">
          <label className="text-[12px] text-newTableText">
            {t('handle', 'Handle / Username')}
          </label>
          <input
            ref={handleInputRef}
            type="text"
            value={handle}
            onChange={(e) => setHandle(e.target.value)}
            placeholder="@username"
            className="px-[12px] py-[8px] bg-newBgColor border border-newTableBorder rounded-[8px] text-[14px] outline-hidden"
          />
        </div>
        <div className="flex flex-col gap-[4px]">
          <label className="text-[12px] text-newTableText">
            {t('display_name', 'Display Name (optional)')}
          </label>
          <input
            type="text"
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            className="px-[12px] py-[8px] bg-newBgColor border border-newTableBorder rounded-[8px] text-[14px] outline-hidden"
          />
        </div>
        <button
          onClick={addAccount}
          disabled={!handle.trim()}
          className="px-[16px] py-[8px] bg-btnPrimary text-white rounded-[8px] text-[14px] font-medium disabled:opacity-50"
        >
          {t('add', 'Add')}
        </button>
      </div>
      )}

      {error && (
        <ErrorState title={t('watchlist_error', 'Failed to load watchlist')} />
      )}

      {!accountList && !error && <TabSkeleton variant="list" />}

      {accountList && accountList.length === 0 && (
        <EmptyState
          icon={<UserIcon />}
          title={t('watchlist_empty_title', 'No watched accounts yet')}
          description={t('watchlist_desc', 'Track public accounts and pages from supported platforms.')}
          action={
            <EmptyStateAction
              permission={['analytics', 'update']}
              onClick={() => handleInputRef.current?.focus()}
            >
              {t('add_first_watched_account', 'Add your first account')}
            </EmptyStateAction>
          }
        />
      )}

      {accountList && accountList.length > 0 && (
        <div className="flex flex-col gap-[8px]">
          {accountList.map((account) => (
            <div
              key={account.id}
              className="flex items-center justify-between gap-[8px] flex-wrap p-[12px] bg-newBgColor border border-newTableBorder rounded-[8px]"
            >
              <div className="flex items-center gap-[12px] flex-wrap">
                <ChannelIdentity
                  identifier={account.provider}
                  providerName={account.providerName}
                  accountName={account.displayName || account.handle}
                  size={28}
                />
                {account.lastError && (
                  <span className="text-[11px] text-amber-600" title={account.lastError}>
                    {t('error', 'Error')}
                  </span>
                )}
                {account.metrics?.[0] && (
                  <span className="text-[12px] text-newTableText">
                    {account.metrics[0].metric}: {account.metrics[0].value}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-[8px]">
                <button
                  type="button"
                  onClick={() =>
                    setGrowthAccount((cur) =>
                      cur?.id === account.id
                        ? null
                        : { id: account.id, name: account.displayName || account.handle }
                    )
                  }
                  aria-pressed={growthAccount?.id === account.id}
                  className={`px-[8px] py-[4px] text-[12px] rounded-[4px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent/60 ${
                    growthAccount?.id === account.id
                      ? 'bg-btnPrimary text-white'
                      : 'bg-newTableHeader text-newTableText'
                  }`}
                >
                  {t('watchlist_growth', 'Growth')}
                </button>
                {canUpdate && (
                <button
                  type="button"
                  onClick={() => toggleEnabled(account.id, account.enabled)}
                  className={`px-[8px] py-[4px] text-[12px] rounded-[4px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent/60 ${
                    account.enabled
                      ? 'bg-(--positive,#32d583) text-white'
                      : 'bg-newTableHeader text-newTableText'
                  }`}
                >
                  {account.enabled
                    ? t('enabled', 'Enabled')
                    : t('disabled', 'Disabled')}
                </button>
                )}
                {canUpdate && (
                <button
                  type="button"
                  onClick={() => removeAccount(account.id)}
                  className="px-[8px] py-[4px] text-[12px] bg-(--negative,#f97066) text-white rounded-[4px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent/60"
                >
                  {t('remove', 'Remove')}
                </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {growthAccount && (
        <WatchlistGrowthChart
          id={growthAccount.id}
          name={growthAccount.name}
          from={from}
          to={to}
        />
      )}
    </div>
  );
};
