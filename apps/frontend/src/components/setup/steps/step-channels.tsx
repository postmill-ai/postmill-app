'use client';

import React from 'react';
import { StepFrame } from '@postmill-ai/frontend/components/setup/step-frame';
import { ChannelsTab } from '@postmill-ai/frontend/components/settings/channels/channels.tab';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

export function StepChannels() {
  const t = useT();
  return (
    <StepFrame
      title={t('setup_channels_title', 'Connect your accounts')}
      subtitle={t(
        'setup_channels_subtitle',
        'Connect the social channels where you want Postmill to publish your posts.'
      )}
    >
      <ChannelsTab />
    </StepFrame>
  );
}
