'use client';

import { FC } from 'react';
import { capitalize } from 'lodash';
import { PlatformIcon } from '@postmill-ai/frontend/components/shared/platform-icon';
import { Integrations } from '@postmill-ai/frontend/components/launches/calendar.context';

export type ChannelPlatformName = Pick<
  Integrations,
  'identifier' | 'providerName'
>;
export type ChannelPlatform = ChannelPlatformName & Pick<Integrations, 'name'>;

export const getChannelPlatformName = (integration: ChannelPlatformName) =>
  integration.providerName?.trim() ||
  capitalize(integration.identifier.split('-')[0]);

export const ChannelPlatformLabel: FC<{
  integration: ChannelPlatform;
  size?: number;
}> = ({ integration, size = 28 }) => {
  const platformName = getChannelPlatformName(integration);

  return (
    <div className="flex min-w-0 flex-1 items-center gap-[10px]">
      <PlatformIcon
        identifier={integration.identifier}
        name={platformName}
        size={size}
        className="shrink-0 rounded-[4px]"
      />
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13px] font-[500] text-textColor">
          {platformName}
        </div>
        <div className="truncate text-[12px] text-newTableText">
          {integration.name}
        </div>
      </div>
    </div>
  );
};
