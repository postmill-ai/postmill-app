'use client';

import React from 'react';
import { EmptyState } from '@postmill-ai/frontend/components/ui/empty-state';
import { Button } from '@postmill-ai/react/form/button';
import { useAddProvider } from '@postmill-ai/frontend/components/launches/add.provider.component';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

export const ComposerNoChannelsBanner: React.FC<{ onAdded: () => void }> = ({
  onAdded,
}) => {
  const t = useT();
  const permissions = usePermissions();
  const addChannel = useAddProvider(onAdded);
  const canCreateChannels =
    !permissions.isResolved || permissions.hasPermission('channels', 'create');

  return (
    <div className="flex justify-center p-[24px]">
      <EmptyState
        className="w-full max-w-[480px]"
        title={t('composer_no_channels_title', 'No channels connected')}
        description={
          canCreateChannels
            ? t(
                'composer_no_channels_desc_drafts',
                'Connect a channel to schedule or publish. You can still save this as a draft.'
              )
            : t(
                'composer_no_channels_desc_drafts_no_permission',
                'Ask an admin to connect a channel to schedule or publish. You can still save this as a draft.'
              )
        }
        action={
          canCreateChannels ? (
            <Button onClick={addChannel}>{t('add_channel', 'Add Channel')}</Button>
          ) : undefined
        }
      />
    </div>
  );
};
