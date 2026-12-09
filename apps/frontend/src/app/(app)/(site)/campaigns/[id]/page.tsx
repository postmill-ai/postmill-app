import { Suspense } from 'react';
import { CampaignDashboardPage } from '@postmill-ai/frontend/components/campaigns/dashboard/campaign-dashboard.page';

export default function CampaignPage() {
  return (
    <Suspense fallback={null}>
      <CampaignDashboardPage />
    </Suspense>
  );
}
