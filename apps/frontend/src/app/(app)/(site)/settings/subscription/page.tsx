'use client';

import { Suspense } from 'react';
import { SubscriptionPanel } from '@postmill-ai/frontend/components/settings/subscription/subscription.panel';

export default function Page() {
  return (
    <Suspense fallback={null}>
      <SubscriptionPanel />
    </Suspense>
  );
}
