'use client';

import { FC } from 'react';
import { DayDetailResponse } from '../utils';
import { Drawer } from '../kit/drawer';
import { ErrorState } from '../kit/states';
import { ChannelIdentity } from '@postmill-ai/frontend/components/shared/channel-identity';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { formatAnalyticsDate } from '../date-range';

interface DayDetailPanelProps {
  data?: DayDetailResponse;
  error?: Error;
  open: boolean;
  onClose: () => void;
  onRetry?: () => void;
}

export const DayDetailPanel: FC<DayDetailPanelProps> = ({ data, error, open, onClose, onRetry }) => {
  const t = useT();
  if (!data) {
    if (!error) return null;
    const title = t('day_drill_fetch_failed', 'Failed to fetch day drill');
    return (
      <Drawer open={open} onClose={onClose} ariaLabel={title}>
        <ErrorState title={title} onRetry={onRetry} />
      </Drawer>
    );
  }

  const formatValue = (value: number) => {
    if (data.format === 'percent') return value.toFixed(1) + '%';
    if (data.format === 'currency') {
      return new Intl.NumberFormat('en-US', {
        style: 'currency',
        currency: 'USD',
      }).format(value);
    }
    return new Intl.NumberFormat().format(Math.round(value));
  };

  return (
    <Drawer open={open} onClose={onClose} ariaLabel={data.label || data.metric}>
        <div className="sticky top-0 bg-newBgColorInner border-b border-newTableBorder px-[20px] py-[14px] flex items-center justify-between z-10">
          <div>
            <h3 className="text-[16px] font-semibold">{data.label || data.metric}</h3>
            <p className="text-[12px] text-newTableText">{formatAnalyticsDate(data.date)}</p>
          </div>
          <button onClick={onClose} className="p-[6px] hover:bg-boxHover rounded-[6px] transition-colors">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
              <path d="M4 4L12 12M12 4L4 12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
          </button>
        </div>

        <div className="p-[20px] space-y-[20px]">
          <div className="text-[40px] font-semibold leading-tight tabular-nums">
            {formatValue(data.value)}
          </div>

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
                      {formatValue(ch.value)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {data.posts.length > 0 && (
            <div>
              <h4 className="text-[13px] font-medium text-newTableText mb-[8px]">{t('posts_on_this_day', 'Posts on this day')}</h4>
              <div className="space-y-[6px]">
                {data.posts.map((post) => (
                  <div key={post.postId} className="px-[12px] py-[8px] bg-newTableHeader rounded-[8px]">
                    <div className="text-[13px] truncate">{post.content}</div>
                    <div className="flex items-center gap-[8px] mt-[4px]">
                      <ChannelIdentity
                        variant="compact"
                        identifier={post.integration.identifier}
                        providerName={post.integration.providerName}
                        accountName={post.integration.name}
                        size={14}
                        className="text-[11px] text-newTableText"
                      />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
    </Drawer>
  );
};
