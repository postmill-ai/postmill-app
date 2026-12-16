'use client';

import { brand } from '@postmill-ai/helpers/brand';
export const Wordmark = ({
  height = 20,
  className = '',
}: {
  height?: number;
  className?: string;
}) => {
  return (
    <span className={className} style={{ fontSize: height, fontWeight: 700, lineHeight: 1 }}>
      {brand.name}
    </span>
  );
};
