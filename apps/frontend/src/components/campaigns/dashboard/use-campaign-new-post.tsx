'use client';

import { useCallback, useState } from 'react';
import { mutate as swrMutate } from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';
import { Composer } from '@postmill-ai/frontend/components/composer/composer';
import { CloseModalButton } from '@postmill-ai/frontend/components/shared/close-modal-button';
import { newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';

export const useCampaignNewPost = (
  campaignId: string,
  onMutate: () => void
) => {
  const fetch = useFetch();
  const t = useT();
  const toaster = useToaster();
  const modals = useModals();
  const [opening, setOpening] = useState(false);

  const openNewPost = useCallback(async () => {
    if (opening) return;
    setOpening(true);
    try {
      const response = await fetch('/integrations/list');
      if (!response.ok) {
        toaster.show(t('failed_load_integrations', 'Failed to load channels'), 'warning');
        return;
      }
      const { integrations } = await response.json();
      if (!integrations?.length) {
        toaster.show(t('no_integrations', 'No channels available'), 'warning');
        return;
      }

      useLaunchStore.getState().setCampaignId(campaignId);
      const close = () => {
        useLaunchStore.getState().setCampaignId(null);
        modals.closeAll();
      };
      const refresh = () => {
        swrMutate(`campaign-drafts-${campaignId}`);
        onMutate();
      };
      modals.openModal({
        fullScreen: true,
        removeLayout: true,
        size: '100%',
        height: '100%',
        withCloseButton: false,
        children: (
          <div className="relative w-full h-full">
            <CloseModalButton onClick={close} />
            <Composer
              date={newDayjs()}
              integrations={integrations}
              allIntegrations={integrations}
              mutate={refresh}
              reopenModal={() => undefined}
              customClose={close}
              padding="p-0"
            />
          </div>
        ),
      });
    } finally {
      setOpening(false);
    }
  }, [campaignId, fetch, modals, onMutate, opening, t, toaster]);

  return { openNewPost, opening };
};
