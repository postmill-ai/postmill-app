'use client';

import { brand } from '@postmill-ai/helpers/brand';
import { TemplateStoreTab } from '@postmill-ai/frontend/components/settings/template-store/template-store.tab';

export default function Page() {
  return brand.marketplace ? <TemplateStoreTab /> : null;
}
