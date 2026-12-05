'use client';

import { forwardRef, useId, type KeyboardEvent } from 'react';
import clsx from 'clsx';
import { useFormContext } from 'react-hook-form';
export const Checkbox = forwardRef<
  null,
  {
    checked?: boolean;
    disableForm?: boolean;
    name?: string;
    className?: string;
    label?: string;
    disabled?: boolean;
    onChange?: (event: {
      target: {
        name?: string;
        value: boolean;
      };
    }) => void;
    variant?: 'default' | 'hollow';
  }
>(function Checkbox(props, ref: any) {
  const { checked, className, label, disableForm, disabled, variant } = props;
  const form = useFormContext();
  const register = disableForm ? {} : form.register(props.name!);
  const watch = disableForm ? false : form.watch(props.name!);
  const val = watch || checked;
  const labelId = useId();

  const changeStatus = () => {
    if (disabled) {
      return;
    }
    props?.onChange?.({
      target: {
        name: props.name!,
        value: !val,
      },
    });
    if (!disableForm) {
      // @ts-ignore
      register?.onChange?.({
        target: {
          name: props.name!,
          value: !val,
        },
      });
    }
  };

  const toggleOnKey = (event: KeyboardEvent) => {
    if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault();
      changeStatus();
    }
  };

  return (
    <div className="flex gap-[10px]">
      <div
        ref={ref}
        {...disableForm ? {} : form.register(props.name!)}
        role="checkbox"
        aria-checked={!!val}
        aria-disabled={disabled || undefined}
        aria-labelledby={label ? labelId : undefined}
        tabIndex={disabled ? -1 : 0}
        onClick={changeStatus}
        onKeyDown={toggleOnKey}
        className={clsx(
          'rounded-[4px] select-none w-[24px] h-[24px] justify-center items-center flex text-white',
          disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer',
          variant === 'default' || !variant
            ? 'bg-[#2b5cd3]'
            : 'border-newTableBorder border-2 bg-newBgColorInner',
          className
        )}
      >
        {val && (
          <div>
            <svg
              xmlns="http://www.w3.org/2000/svg"
              viewBox="0 0 24 24"
              width="20"
              height="20"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <polyline points="20 6 9 17 4 12"></polyline>
            </svg>
          </div>
        )}
      </div>
      {!!label && (
        <div id={labelId} onClick={changeStatus}>
          {label}
        </div>
      )}
    </div>
  );
});
