import {
  ButtonHTMLAttributes,
  FC,
  MouseEventHandler,
} from 'react';
import clsx from 'clsx';
import { CloseIcon } from '@postmill-ai/frontend/components/ui/icons';

export const RemoveBadge: FC<
  Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onClick' | 'type'> & {
    label: string;
    onClick: MouseEventHandler<HTMLButtonElement>;
    className?: string;
  }
> = ({ label, onClick, className, ...rest }) => (
  <button
    {...rest}
    type="button"
    aria-label={label}
    data-tooltip-id="tooltip"
    data-tooltip-content={label}
    onClick={onClick}
    className={clsx(
      'flex h-[16px] w-[16px] shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-red-500 p-0 text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-btnPrimary',
      className
    )}
  >
    <CloseIcon
      size={12}
      aria-hidden="true"
      focusable="false"
      className="pointer-events-none"
    />
  </button>
);
