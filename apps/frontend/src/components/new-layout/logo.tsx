'use client';

import { brand } from '@postmill-ai/helpers/brand';
export const Logo = ({
  size = 60,
  className = 'mt-[8px]',
}: {
  size?: number;
  className?: string;
}) => {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      className={className}
      style={{ minWidth: size, minHeight: size }}
    >
      <title>{brand.name}</title>
      <rect width="64" height="64" rx="16" fill={brand.accent} />
      <path d="M43 18a18 18 0 1 0 0 28" stroke="white" strokeWidth="8" />
      <path fill="#99f5ce" d="M30 22v20l18-10z" />
    </svg>
  );
};
