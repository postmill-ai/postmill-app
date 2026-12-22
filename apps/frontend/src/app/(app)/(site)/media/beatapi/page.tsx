'use client';

import dynamic from 'next/dynamic';

const BeatApiStudio = dynamic(
  () => import('@postmill-ai/frontend/components/media-tools/beatapi/beatapi-studio').then((m) => m.BeatApiStudio),
  { ssr: false }
);

export default function BeatApiPage() {
  return <BeatApiStudio />;
}
