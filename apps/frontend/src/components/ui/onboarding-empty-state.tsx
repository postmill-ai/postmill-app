'use client';

import React, { FC, ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { EmptyState } from './empty-state';
import { EmptyState as AnalyticsEmptyState } from '@postmill-ai/frontend/components/analytics/kit/states';
import { EmptyStateAction } from './empty-state-action';
import { useOnboardingState } from './use-onboarding-state';
import { useAddProvider } from '@postmill-ai/frontend/components/launches/add.provider.component';

type Topic = 'posts' | 'inbox' | 'media' | 'analytics' | 'recommendations';

interface OnboardingEmptyStateProps {
  icon?: ReactNode;
  title: string;
  description: string;
  topic?: Topic;
  filtered?: boolean;
  onClearFilters?: () => void;
  clearFiltersLabel?: string;
  isInboxPage?: boolean;
  panel?: boolean;
  className?: string;
}

export const OnboardingEmptyState: FC<OnboardingEmptyStateProps> = ({
  icon,
  title,
  description,
  topic = 'posts',
  filtered,
  onClearFilters,
  clearFiltersLabel,
  isInboxPage,
  panel,
  className,
}) => {
  const t = useT();
  const router = useRouter();
  const addChannel = useAddProvider();
  const { hasChannels, hasPosts, mediaProviderActive, isLoading } = useOnboardingState();
  let action: ReactNode;

  if (filtered && onClearFilters) {
    action = (
      <EmptyStateAction secondary onClick={onClearFilters}>
        {clearFiltersLabel ?? t('clear_filters', 'Clear filters')}
      </EmptyStateAction>
    );
  } else if (!filtered && !isLoading) {
    if (topic === 'media') {
      action = mediaProviderActive === false ? (
        <EmptyStateAction
          permission={['media-config', 'manage']}
          onClick={() => router.push('/settings/content/ai-media')}
        >
          {t('set_up_media_generation', 'Set up media generation')}
        </EmptyStateAction>
      ) : mediaProviderActive === true ? (
        <EmptyStateAction permission={['media', 'create']} onClick={() => router.push('/media')}>
          {t('open_a_studio', 'Open a studio')}
        </EmptyStateAction>
      ) : undefined;
    } else if (!hasChannels) {
      action = (
        <EmptyStateAction permission={['channels', 'create']} onClick={addChannel}>
          {t('connect_a_channel', 'Connect a channel')}
        </EmptyStateAction>
      );
    } else if (hasPosts === false) {
      action = (
        <EmptyStateAction permission={['posts', 'create']} onClick={() => router.push('/posts/post')}>
          {t('create_your_first_post', 'Create your first post')}
        </EmptyStateAction>
      );
    } else if (topic === 'inbox' && !isInboxPage) {
      action = (
        <EmptyStateAction onClick={() => router.push('/replies')}>
          {t('open_inbox', 'Open inbox')}
        </EmptyStateAction>
      );
    } else if (topic === 'recommendations') {
      action = (
        <EmptyStateAction onClick={() => router.push('/analytics')}>
          {t('view_analytics', 'View analytics')}
        </EmptyStateAction>
      );
    } else {
      action = (
        <EmptyStateAction permission={['posts', 'create']} onClick={() => router.push('/posts/post')}>
          {t('create_a_post', 'Create a post')}
        </EmptyStateAction>
      );
    }
  }

  return panel ? (
    <AnalyticsEmptyState icon={icon} title={title} description={description} action={action} />
  ) : (
    <EmptyState icon={icon} title={title} description={description} action={action} className={className} />
  );
};
