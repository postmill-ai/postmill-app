import type { FC } from 'react';
import type { ChannelPreset } from '@postmill-ai/nestjs-libraries/integrations/social/channel-presets';
import { fitWithin } from './panels/fit-within';

export const FormatPresetIcon: FC<{
  preset: Pick<ChannelPreset, 'width' | 'height'>;
  size?: number;
}> = ({ preset, size = 40 }) => {
  const fit = fitWithin(preset.width, preset.height, size - 12, size - 12);
  return (
    <span
      aria-hidden="true"
      className="flex shrink-0 items-center justify-center rounded-[8px] border border-newTableBorder bg-newBgColor"
      style={{ width: size, height: size }}
    >
      <span
        className="rounded-[2px] border-2 border-textColor/40"
        style={{ width: Math.max(fit.width, 8), height: Math.max(fit.height, 8) }}
      />
    </span>
  );
};
