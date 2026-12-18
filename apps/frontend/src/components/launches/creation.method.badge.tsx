import { FC } from 'react';
import clsx from 'clsx';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

type CreationMethod = 'UNKNOWN' | 'WEB' | 'API' | 'MCP' | 'AUTOPOST' | 'CLI' | 'IMPORT';

interface Props {
  creationMethod?: CreationMethod | string | null;
  size?: 'xs' | 'sm' | 'md';
  className?: string;
  ringColor?: string;
}

export const CreationMethodBadge: FC<Props> = ({
  creationMethod,
  size = 'xs',
  className,
  ringColor,
}) => {
  const t = useT();
  if (!creationMethod || creationMethod === 'UNKNOWN') return null;
  const tooltip =
    creationMethod === 'AUTOPOST'
      ? t('auto_posted_by_system', 'Auto-posted by system')
      : creationMethod === 'IMPORT'
      ? t('imported_from_connected_channel', 'Imported from the connected channel')
      : t('created_via_method', 'Created via {{method}}', { method: creationMethod });
  const label = creationMethod === 'IMPORT' ? t('imported', 'Imported') : creationMethod;

  const sizeClasses =
    size === 'xs'
      ? 'h-[12px] px-[4px] text-[7px]'
      : size === 'md'
      ? 'h-[22px] px-[10px] text-[12px]'
      : 'h-[18px] px-[8px] text-[10px]';

  return (
    <div
      className={clsx(
        'inline-flex items-center justify-center rounded-full text-white font-bold uppercase tracking-wide leading-none cursor-default',
        sizeClasses,
        creationMethod === 'WEB' && 'bg-[#6b7280]',
        creationMethod === 'API' && 'bg-[#2563eb]',
        creationMethod === 'MCP' && 'bg-[#1d9bf0]',
        creationMethod === 'AUTOPOST' && 'bg-[#d97706]',
        creationMethod === 'CLI' && 'bg-[#0f766e]',
        creationMethod === 'IMPORT' && 'bg-btnPrimary',
        className
      )}
      style={ringColor ? { boxShadow: `0 0 0 2px ${ringColor}` } : undefined}
      data-tooltip-id="tooltip"
      data-tooltip-content={tooltip}
    >
      {label}
    </div>
  );
};
