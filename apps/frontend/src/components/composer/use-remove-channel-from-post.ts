'use client';

import { useCallback } from 'react';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';
import { useDecisionModal } from '@postmill-ai/frontend/components/layout/new-modal';
import { Integrations } from '@postmill-ai/frontend/components/launches/calendar.context';
import { getChannelPlatformName } from '@postmill-ai/frontend/components/shared/channel-platform-label';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

export const useRemoveChannelFromPost = () => {
  const t = useT();
  const decision = useDecisionModal();
  const addOrRemoveSelectedIntegration = useLaunchStore(
    (state) => state.addOrRemoveSelectedIntegration,
  );

  return useCallback(
    async (integration: Integrations) => {
      const platform = getChannelPlatformName(integration);
      const approved = await decision.open({
        title: t(
          'remove_platform_from_post_title',
          'Remove {{platform}} from this post?',
          { platform, interpolation: { escapeValue: false } },
        ),
        description: t(
          'remove_platform_from_post_description',
          "This post won't go to {{platform}} ({{account}}). Your {{platform}} account stays connected to Postmill.",
          {
            platform,
            account: integration.name,
            interpolation: { escapeValue: false },
          },
        ),
        approveLabel: t('remove_from_post', 'Remove from post'),
        cancelLabel: t('cancel', 'Cancel'),
        approveDanger: true,
      });

      if (!approved) {
        return false;
      }

      addOrRemoveSelectedIntegration(integration, {});
      return true;
    },
    [addOrRemoveSelectedIntegration, decision, t],
  );
};
