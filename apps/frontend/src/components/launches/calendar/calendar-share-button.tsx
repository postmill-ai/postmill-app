'use client';

import React from 'react';
import { Button } from '@postmill-ai/react/form/button';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { CalendarShareDialog } from './calendar-share-dialog';
import { useCalendar } from './context';

export const CalendarShareButton = () => {
  const t = useT();
  const modal = useModals();
  const permissions = usePermissions();
  const { campaigns } = useCalendar();
  if (permissions.isResolved && !permissions.hasPermission('posts', 'update')) return null;

  return (
    <Button
      secondary
      className="h-[42px] whitespace-nowrap"
      onClick={() => modal.openModal({
        title: t('share_with_client', 'Share with client'),
        size: 560,
        children: <CalendarShareDialog campaigns={campaigns} />,
      })}
    >
      {t('share_with_client', 'Share with client')}
    </Button>
  );
};
