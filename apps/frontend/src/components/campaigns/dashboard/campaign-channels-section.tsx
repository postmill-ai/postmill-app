'use client';

import { FC, useState } from 'react';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import ProviderIcon from '@postmill-ai/frontend/components/shared/provider-icon';
import { useAddProvider } from '@postmill-ai/frontend/components/launches/add.provider.component';
import { KebabMenu } from '@postmill-ai/frontend/components/ui/kebab-menu';
import { Button } from '@postmill-ai/react/form/button';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';

interface CampaignChannel {
  id: string;
  name: string;
  picture: string | null;
  providerIdentifier: string;
  postCount: number;
}

const CHANNEL_DISPLAY_LIMIT = 10;

export const CampaignChannelsSection: FC<{
  campaignId: string;
  channels: CampaignChannel[];
  onMutate: () => void;
}> = ({ campaignId, channels, onMutate }) => {
  const t = useT();
  const permissions = usePermissions();
  const canAddChannels =
    !permissions.isResolved || permissions.hasPermission('channels', 'create');
  const addChannel = useAddProvider(onMutate, false, campaignId);
  const inviteClient = useAddProvider(onMutate, true, campaignId);
  const [showAll, setShowAll] = useState(false);
  const visibleChannels = showAll
    ? channels
    : channels.slice(0, CHANNEL_DISPLAY_LIMIT);
  const hiddenCount = channels.length - visibleChannels.length;

  return (
    <div className="flex flex-col gap-[16px] p-[16px] border border-newTableBorder rounded-[12px] bg-newBgColor">
      <div className="flex items-center justify-between gap-[12px]">
        <div className="flex flex-col">
          <h3 className="text-[16px] font-semibold text-textColor">
            {t('channels', 'Channels')}
          </h3>
          <span className="text-[12px] text-newTableText">
            {t('campaign_channels_hint', 'Channels this campaign publishes to')}
          </span>
        </div>
        {canAddChannels && (
          <div className="flex items-center gap-[8px]">
            <Button onClick={addChannel} className="h-[32px]! px-[12px]! text-[13px]">
              {t('campaign_add_channel', 'Add channel')}
            </Button>
            <KebabMenu
              ariaLabel={t('channel_actions', 'Channel actions')}
              items={[{ label: t('invite_client', 'Invite Client'), onClick: inviteClient }]}
            />
          </div>
        )}
      </div>

      {channels.length === 0 ? (
        <div className="text-[13px] text-newTableText py-[8px]">
          {t(
            'no_campaign_channels',
            'No channels yet. Add a channel or invite a client to connect one.'
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-[8px]">
          {visibleChannels.map((channel) => (
            <div
              key={channel.id}
              className="flex items-center gap-[10px] px-[12px] py-[8px] rounded-[8px] bg-newBgColorInner border border-newTableBorder min-w-0"
            >
              <ProviderIcon
                identifier={channel.providerIdentifier}
                name={channel.name}
                size={28}
              />
              <div className="flex flex-col min-w-0">
                <span className="text-[13px] text-textColor truncate">{channel.name}</span>
                <span className="text-[11px] text-newTableText">
                  {channel.postCount === 1
                    ? t('one_post', '1 post')
                    : t('n_posts', '{{count}} posts', { count: channel.postCount })}
                </span>
              </div>
            </div>
          ))}
          {hiddenCount > 0 && (
            <button
              type="button"
              onClick={() => setShowAll(true)}
              className="col-span-full text-start text-[12px] text-btnPrimaryAccent hover:underline py-[4px]"
            >
              +{hiddenCount} {t('more_lowercase', 'more')}
            </button>
          )}
          {showAll && channels.length > CHANNEL_DISPLAY_LIMIT && (
            <button
              type="button"
              onClick={() => setShowAll(false)}
              className="col-span-full text-start text-[12px] text-newTableText hover:underline py-[4px]"
            >
              {t('show_less', '- Show less')}
            </button>
          )}
        </div>
      )}
    </div>
  );
};
