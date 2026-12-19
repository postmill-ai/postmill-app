'use client';

import { FC } from 'react';
import { MetricDetailResponse, MetricMover } from '../utils';
import { AreaChart } from '../charts/area.chart';
import { CHART_PALETTE } from '../kit/palette';
import { Drawer } from '../kit/drawer';
import { ErrorState } from '../kit/states';
import { ChannelIdentity } from '@postmill-ai/frontend/components/shared/channel-identity';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

interface MetricDetailPanelProps {
  data?: MetricDetailResponse;
  error?: Error;
  open: boolean;
  onClose: () => void;
  onRetry?: () => void;
}

export const MetricDetailPanel: FC<MetricDetailPanelProps> = ({ data, error, open, onClose, onRetry }) => {
  const t = useT();
  if (!data) {
    if (!error) return null;
    const title = t('metric_drill_fetch_failed', 'Failed to fetch metric drill');
    return (
      <Drawer open={open} onClose={onClose} ariaLabel={title}>
        <ErrorState title={title} onRetry={onRetry} />
      </Drawer>
    );
  }

  const isPositive = (data.percentageChange ?? 0) >= 0;

  const formatValue = (value: number) => {
    if (data.format === 'percent') return value.toFixed(1) + '%';
    if (data.format === 'currency') return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(value);
    return new Intl.NumberFormat().format(Math.round(value));
  };

  const changeSuffix = data.format === 'percent' ? 'pp' : '%';
  const displayTotal = formatValue(data.total);

  const renderMovers = (movers: MetricMover[], direction: 'up' | 'down') => (
    <div>
      <h4 className={`text-[13px] font-medium mb-[6px] ${direction === 'up' ? 'text-(--positive,#32d583)' : 'text-(--negative,#f97066)'}`}>
        {direction === 'up'
          ? t('biggest_movers_up', 'Biggest Movers ↑')
          : t('biggest_movers_down', 'Biggest Movers ↓')}
      </h4>
      {movers.slice(0, 3).map((m) => {
        const channel = data.byChannel.find(
          (ch) => ch.integrationId === m.integrationId
        );
        return (
          <div key={m.integrationId} className="text-[12px] py-[4px] flex justify-between">
            <ChannelIdentity
              variant="compact"
              identifier={m.identifier ?? channel?.identifier ?? ''}
              providerName={m.providerName ?? channel?.providerName}
              accountName={m.name}
              size={14}
            />
            <span className="tabular-nums font-medium">
              {m.percentageChange === null
                ? '—'
                : `${direction === 'up' ? '+' : ''}${m.percentageChange.toFixed(1)}${changeSuffix}`}
            </span>
          </div>
        );
      })}
    </div>
  );

  return (
    <Drawer open={open} onClose={onClose} ariaLabel={data.label}>
        <div className="sticky top-0 bg-newBgColorInner border-b border-newTableBorder px-[20px] py-[14px] flex items-center justify-between z-10">
          <div>
            <h3 className="text-[16px] font-semibold">{data.label}</h3>
            <p className="text-[12px] text-newTableText">{data.metric}</p>
          </div>
          <button
            onClick={onClose}
            aria-label={t('close', 'Close')}
            className="p-[6px] hover:bg-boxHover rounded-[6px] transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent/60"
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
              <path d="M4 4L12 12M12 4L4 12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
          </button>
        </div>

        <div className="p-[20px] space-y-[20px]">
          <div className="flex items-baseline gap-[12px]">
            <div className="text-[40px] font-semibold leading-tight tabular-nums">{displayTotal}</div>
            {data.percentageChange != null && data.percentageChange !== 0 && (
              <div className={`flex items-center gap-[4px] text-[14px] font-medium ${isPositive ? 'text-(--positive,#32d583)' : 'text-(--negative,#f97066)'}`}>
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none" className={isPositive ? '' : 'rotate-180'}>
                  <path d="M6 2.5L10 7.5H2L6 2.5Z" fill="currentColor" />
                </svg>
                <span className="tabular-nums">{Math.abs(data.percentageChange).toFixed(1)}{data.format === 'percent' ? 'pp' : '%'}</span>
              </div>
            )}
          </div>

          {data.series.length > 1 && (
            <div className="h-[200px]">
              <AreaChart data={data.series} color={CHART_PALETTE[0]} height={200} format={data.format === 'percent' ? 'percent' : 'number'} />
            </div>
          )}

          {data.byChannel.length > 0 && (
            <div>
              <h4 className="text-[13px] font-medium text-newTableText mb-[8px]">{t('by_channel', 'By Channel')}</h4>
              <div className="space-y-[6px]">
                {data.byChannel.map((ch) => (
                  <div key={ch.integrationId} className="flex items-center gap-[10px] px-[12px] py-[8px] bg-newTableHeader rounded-[8px]">
                    <ChannelIdentity
                      identifier={ch.identifier}
                      providerName={ch.providerName}
                      accountName={ch.name}
                      size={24}
                      className="flex-1"
                    />
                    <span className="text-[14px] font-semibold tabular-nums">
                      {formatValue(ch.value || 0)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {data.topPosts.length > 0 && (
            <div>
              <h4 className="text-[13px] font-medium text-newTableText mb-[8px]">{t('top_posts', 'Top Posts')}</h4>
              <div className="space-y-[6px]">
                {data.topPosts.slice(0, 5).map((post) => {
                  const channel = data.byChannel.find((ch) => ch.integrationId === post.integrationId);
                  return (
                    <div key={post.postId} className="px-[12px] py-[8px] bg-newTableHeader rounded-[8px]">
                      <div className="text-[13px] truncate">{post.content}</div>
                      <div className="text-[11px] text-newTableText mt-[4px] flex items-center gap-[4px]">
                        <ChannelIdentity
                          variant="compact"
                          identifier={
                            post.integration?.identifier ??
                            channel?.identifier ??
                            ''
                          }
                          providerName={
                            post.integration?.providerName ??
                            channel?.providerName
                          }
                          accountName={
                            post.integration?.name ??
                            channel?.name ??
                            post.integrationId
                          }
                          size={14}
                        />
                        <span>·</span>
                        {formatValue(post.value)}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {(data.movers.up.length > 0 || data.movers.down.length > 0) && (
            <div className="grid grid-cols-2 gap-[12px]">
              {data.movers.up.length > 0 && renderMovers(data.movers.up, 'up')}
              {data.movers.down.length > 0 && renderMovers(data.movers.down, 'down')}
            </div>
          )}
        </div>
    </Drawer>
  );
};
