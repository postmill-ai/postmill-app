'use client';

import {
  FC,
  useCallback,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import clsx from 'clsx';

export const Slider: FC<{
  value: 'on' | 'off';
  fill?: boolean;
  onChange: (value: 'on' | 'off') => void;
  /** Accessible name for the switch — use the visible label of the setting it controls. */
  ariaLabel?: string;
  /** Id of the visible element that names the switch. Takes precedence over `ariaLabel`. */
  ariaLabelledby?: string;
  /** Exposes a busy state while a change is being persisted. */
  ariaBusy?: boolean;
  disabled?: boolean;
  className?: string;
  /** Extra click handling, e.g. stopping propagation inside a clickable card. */
  onClick?: (event: MouseEvent<HTMLDivElement>) => void;
}> = (props) => {
  const {
    value,
    onChange,
    fill,
    ariaLabel,
    ariaLabelledby,
    ariaBusy,
    disabled,
    className,
  } = props;
  const change = useCallback(() => {
    if (disabled) {
      return;
    }
    onChange(value === 'on' ? 'off' : 'on');
  }, [disabled, value, onChange]);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== ' ' && event.key !== 'Enter') {
      return;
    }
    event.preventDefault();
    // Keep the activation from also triggering a surrounding click/key handler.
    event.stopPropagation();
    change();
  };
  const onClick = (event: MouseEvent<HTMLDivElement>) => {
    props.onClick?.(event);
    change();
  };
  return (
    <div
      role="switch"
      aria-checked={value === 'on'}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledby}
      aria-busy={ariaBusy || undefined}
      aria-disabled={disabled || undefined}
      tabIndex={disabled ? -1 : 0}
      onClick={onClick}
      onKeyDown={onKeyDown}
      className={clsx(
        'w-[57px] h-[34px] p-[4px] border-fifth border rounded-[100px] select-none',
        disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer',
        'focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-btnPrimary focus-visible:ring-offset-2 focus-visible:ring-offset-newBgColor',
        value === 'on' && fill && 'bg-btnPrimary',
        className
      )}
    >
      <div className="w-full h-full relative rounded-[100px]">
        <div
          className={clsx(
            'absolute left-0 top-0 w-[24px] h-[24px] bg-white rounded-full transition-all',
            value === 'on' ? 'left-[100%] -translate-x-[100%]' : 'left-0'
          )}
        />
      </div>
    </div>
  );
};
