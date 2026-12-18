'use client';
import { FC, useCallback } from 'react';
import clsx from 'clsx';
import { ChevronUpIcon } from '@postmill-ai/frontend/components/ui/icons';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

const Arrow: FC<{
  flip: boolean;
}> = (props) => {
  const { flip } = props;
  return (
    <ChevronUpIcon
      style={{
        transform: !flip ? 'rotate(180deg)' : '',
      }}
    />
  );
};
export const UpDownArrow: FC<{
  isUp: boolean;
  isDown: boolean;
  onChange: (type: 'up' | 'down') => void;
}> = (props) => {
  const { isUp, isDown, onChange } = props;
  const t = useT();
  const changePosition = useCallback(
    (type: 'up' | 'down') => () => {
      onChange(type);
    },
    []
  );
  return (
    <div className="flex flex-col gap-[8px] pt-[8px]">
      <button
        type="button"
        onClick={changePosition('up')}
        aria-label={t('move_up', 'Move up')}
        data-tooltip-id="tooltip"
        data-tooltip-content={t('move_up', 'Move up')}
        className={clsx(
          'outline-hidden w-[20px] h-[20px] flex justify-center items-center',
          isUp
            ? 'cursor-pointer'
            : 'pointer-events-none text-textColor opacity-50'
        )}
      >
        <Arrow flip={true} />
      </button>
      <button
        type="button"
        onClick={changePosition('down')}
        aria-label={t('move_down', 'Move down')}
        data-tooltip-id="tooltip"
        data-tooltip-content={t('move_down', 'Move down')}
        className={clsx(
          'outline-hidden rounded-bl-[20px] w-[20px] h-[20px] flex justify-center items-center',
          isDown
            ? 'cursor-pointer'
            : 'pointer-events-none text-textColor opacity-50'
        )}
      >
        <Arrow flip={false} />
      </button>
    </div>
  );
};
