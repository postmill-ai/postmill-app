'use client';

import React, { Suspense } from 'react';
import { TemplateStoreCallback } from '@postmill-ai/frontend/components/settings/template-store/template-store-callback';

export default function Page() {
  return (
    <Suspense fallback={null}>
      <TemplateStoreCallback />
    </Suspense>
  );
}
