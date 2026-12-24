'use client';

import dynamic from 'next/dynamic';

const ToApisStudio = dynamic(
  () => import('@postmill-ai/frontend/components/media-tools/toapis/toapis-studio').then((m) => m.ToApisStudio),
  { ssr: false }
);

export default function ToApisPage() {
  return <ToApisStudio />;
}
