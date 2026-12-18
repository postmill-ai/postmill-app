'use client';

import React, { FC } from 'react';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { OnboardingEmptyState } from '@postmill-ai/frontend/components/ui/onboarding-empty-state';
import { CalendarIcon, FilterIcon } from '@postmill-ai/frontend/components/ui/icons';
import { useCalendar } from './context';

export const PostsEmptyState: FC = () => {
  const t = useT();
  const { appliedFilterCount, clearAllFilters } = useCalendar();
  const filtered = appliedFilterCount > 0;

  return (
    <OnboardingEmptyState
      icon={filtered ? <FilterIcon /> : <CalendarIcon />}
      title={filtered
        ? t('comment_inbox.no_filtered_results', 'Nothing matches these filters')
        : t('posts_empty_title', 'No posts in this view')}
      description={filtered
        ? t('empty_state_clear_filters_description', 'Clear the filters to see your content again.')
        : t('posts_empty_description', 'Plan, draft and schedule social posts from one calendar.')}
      filtered={filtered}
      onClearFilters={clearAllFilters}
      className="w-full max-w-[520px]"
    />
  );
};
