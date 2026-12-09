'use client';

import { FC, useState } from 'react';
import SafeImage from '@postmill-ai/react/helpers/safe.image';
import { fitWithin } from './panels/fit-within';

interface FormatIconProps {
  provider?: string;
  width: number;
  height: number;
}

export const FormatIcon: FC<FormatIconProps> = ({ provider, width, height }) => {
  const [failedProvider, setFailedProvider] = useState<string>();
  const glyph = fitWithin(width, height, 26, 26);

  if (!provider || failedProvider === provider) {
    return (
      <span
        aria-hidden="true"
        data-testid="format-aspect-glyph"
        className="rounded-[2px] border-2 border-textColor/40"
        style={{
          width: Math.max(glyph.width, 12),
          height: Math.max(glyph.height, 12),
        }}
      />
    );
  }

  return (
    <SafeImage
      src={`/icons/platforms/${provider}.png`}
      alt={provider}
      width={28}
      height={28}
      className="w-[28px] h-[28px] object-contain"
      onError={() => setFailedProvider(provider)}
    />
  );
};
