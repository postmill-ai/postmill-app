'use client';

import { FC, useCallback, useState } from 'react';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { OverflowTabs } from '@postmill-ai/frontend/components/ui/overflow-tabs';
import { BestTimeTab } from './best-time.tab';
import { RecommendationsTab } from './recommendations.tab';
import { AlertsSection } from './alerts.section';
import { ContentInsightsSection } from './content-insights.section';
import { HealthSection } from './health.section';
import {
  INSIGHTS_SECTIONS,
  InsightsContentStatus,
  InsightsSection,
} from './insights.types';

interface InsightsTabProps {
  integrations?: string[];
  section?: string;
  onSectionChange: (section: InsightsSection) => void;
}

export const InsightsTab: FC<InsightsTabProps> = ({
  integrations,
  section,
  onSectionChange,
}) => {
  const t = useT();
  const [candidate, setCandidate] = useState<InsightsSection>('best-time');
  const labels: Record<InsightsSection, string> = {
    'best-time': t('analytics_tab_best_time', 'Best time'),
    recommendations: t('analytics_tab_recommendations', 'Recommendations'),
    content: t('analytics_insights_content', 'What works'),
    alerts: t('analytics_insights_alerts', 'Alerts'),
    health: t('analytics_insights_health', 'Channel health'),
  };
  const validSection = INSIGHTS_SECTIONS.includes(section as InsightsSection)
    ? (section as InsightsSection)
    : undefined;
  const activeSection = validSection || candidate;

  const handleContentStatus = useCallback(
    (status: InsightsContentStatus) => {
      if (validSection) return;
      if (status === 'content') {
        onSectionChange(activeSection);
        return;
      }

      const index = INSIGHTS_SECTIONS.indexOf(activeSection);
      if (index < INSIGHTS_SECTIONS.length - 1) {
        setCandidate(INSIGHTS_SECTIONS[index + 1]);
      } else {
        onSectionChange('best-time');
      }
    },
    [activeSection, onSectionChange, validSection]
  );

  const handleSelect = useCallback(
    (key: string) => {
      if (INSIGHTS_SECTIONS.includes(key as InsightsSection)) {
        onSectionChange(key as InsightsSection);
      }
    },
    [onSectionChange]
  );

  const panelId = `insights-${activeSection}`;
  const tabId = `${panelId}-tab`;

  return (
    <div className="space-y-[24px]">
      <OverflowTabs
        items={INSIGHTS_SECTIONS.map((key) => ({
          key,
          label: labels[key],
          id: `insights-${key}-tab`,
          panelId: key === activeSection ? `insights-${key}` : undefined,
        }))}
        activeKey={activeSection}
        onSelect={handleSelect}
        variant="pill"
        semantics="tabs"
        ariaLabel={t('more_insights_tabs', 'More insights tabs')}
        listAriaLabel={t('analytics_insights_tabs', 'Insights sections')}
      />

      <section
        key={activeSection}
        id={panelId}
        role="tabpanel"
        aria-labelledby={tabId}
      >
        {activeSection !== 'best-time' && (
          <h2 className="text-[18px] font-semibold mb-[16px]">
            {labels[activeSection]}
          </h2>
        )}
        {activeSection === 'best-time' && (
          <BestTimeTab
            integrations={integrations}
            onContentStatus={handleContentStatus}
          />
        )}
        {activeSection === 'recommendations' && (
          <RecommendationsTab onContentStatus={handleContentStatus} />
        )}
        {activeSection === 'content' && (
          <ContentInsightsSection onContentStatus={handleContentStatus} />
        )}
        {activeSection === 'alerts' && (
          <AlertsSection onContentStatus={handleContentStatus} />
        )}
        {activeSection === 'health' && (
          <HealthSection onContentStatus={handleContentStatus} />
        )}
      </section>
    </div>
  );
};
