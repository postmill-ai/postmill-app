'use client';

import { FC } from 'react';
import clsx from 'clsx';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { PlatformIcon } from '@postmill-ai/frontend/components/shared/platform-icon';

export interface ChannelIdentityData {
  identifier: string;
  providerName?: string | null;
  accountName?: string | null;
}

export const formatChannelCompactLabel = (
  channel: Pick<ChannelIdentityData, 'providerName' | 'accountName'>,
  includeAccount = true
) => {
  const providerName = channel.providerName || 'Unavailable platform';
  return includeAccount && channel.accountName
    ? `${providerName} · ${channel.accountName}`
    : providerName;
};

export const ChannelIdentity: FC<ChannelIdentityData & {
  variant?: 'default' | 'compact';
  size?: number;
  className?: string;
}> = ({
  identifier,
  providerName,
  accountName,
  variant = 'default',
  size = variant === 'compact' ? 16 : 28,
  className,
}) => {
  const t = useT();
  const resolvedProviderName =
    providerName || t('unavailable_platform', 'Unavailable platform');
  const resolvedAccountName =
    accountName || t('unnamed_channel', 'Unnamed channel');

  if (variant === 'compact') {
    return (
      <span
        className={clsx('inline-flex min-w-0 items-center gap-[6px]', className)}
        aria-label={`${resolvedProviderName}, ${resolvedAccountName}`}
      >
        <PlatformIcon
          identifier={identifier}
          name={resolvedProviderName}
          size={size}
          className="shrink-0 rounded-[3px]"
        />
        <span className="truncate">
          {formatChannelCompactLabel({
            providerName: resolvedProviderName,
            accountName: resolvedAccountName,
          })}
        </span>
      </span>
    );
  }

  return (
    <div
      className={clsx('flex min-w-0 items-center gap-[10px]', className)}
      aria-label={`${resolvedProviderName}, ${resolvedAccountName}`}
    >
      <PlatformIcon
        identifier={identifier}
        name={resolvedProviderName}
        size={size}
        className="shrink-0 rounded-[5px]"
      />
      <div className="min-w-0 flex-1">
        <div className="truncate text-[14px] font-medium text-textColor">
          {resolvedProviderName}
        </div>
        <div className="truncate text-[12px] text-newTableText">
          {resolvedAccountName}
        </div>
      </div>
    </div>
  );
};
