'use client';

import { useIntegrationList } from '@postmill-ai/frontend/components/launches/helpers/use.integration.list';
import { useDashboardSummary } from '@postmill-ai/frontend/components/dashboard/hooks/useDashboardSummary';

export const useOnboardingState = () => {
  const { data: integrations, isLoading: integrationsLoading } = useIntegrationList();
  const { data: summary, isLoading: summaryLoading } = useDashboardSummary();
  const channels = Array.isArray(integrations) ? integrations : [];

  return {
    hasChannels: channels.length > 0,
    hasPosts: summary ? summary.totalPosts > 0 : undefined,
    mediaProviderActive: summary?.mediaProviderActive,
    isLoading: integrationsLoading || summaryLoading,
  };
};
