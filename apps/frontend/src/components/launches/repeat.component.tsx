'use client';

import {
  FC,
  KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useClickOutside } from '@mantine/hooks';
import clsx from 'clsx';
import { RepeatIcon, DropdownArrowIcon } from '@postmill-ai/frontend/components/ui/icons';
const getList = (t: (key: string, fallback: string) => string) => [
  {
    value: 1,
    label: t('day', 'Day'),
  },
  {
    value: 2,
    label: t('two_days', 'Two Days'),
  },
  {
    value: 3,
    label: t('three_days', 'Three Days'),
  },
  {
    value: 4,
    label: t('four_days', 'Four Days'),
  },
  {
    value: 5,
    label: t('five_days', 'Five Days'),
  },
  {
    value: 6,
    label: t('six_days', 'Six Days'),
  },
  {
    value: 7,
    label: t('week', 'Week'),
  },
  {
    value: 14,
    label: t('two_weeks', 'Two Weeks'),
  },
  {
    value: 30,
    label: t('month', 'Month'),
  },
  {
    value: null,
    label: t('cancel', 'Cancel'),
  },
];
// Choosing Cancel stores 0 (`Number(null)`), so `null` and `0` both mean Never.
const isSelected = (value: number | null, repeat: number | null) =>
  value === null ? !repeat : value === repeat;

export const RepeatComponent: FC<{
  repeat: number | null;
  onChange: (newVal: number) => void;
}> = (props) => {
  const { repeat, onChange } = props;
  const t = useT();
  const list = useMemo(() => getList(t), [t]);
  const [isOpen, setIsOpen] = useState(false);
  const menuId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const ref = useClickOutside(() => {
    if (!isOpen) {
      return;
    }
    setIsOpen(false);
  });

  const everyLabel = useMemo(() => {
    if (!repeat) {
      return '';
    }
    return list.find((p) => p.value === repeat)?.label;
  }, [repeat, list]);

  const focusOption = useCallback(
    (index: number) => {
      const count = list.length;
      const next = ((index % count) + count) % count;
      optionRefs.current[next]?.focus();
    },
    [list.length]
  );

  // Opening the menu moves focus into it — to the selected interval (or the
  // first one) — so keyboard users start where the current value is.
  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const selected = list.findIndex((p) => isSelected(p.value, repeat));
    optionRefs.current[selected >= 0 ? selected : 0]?.focus();
  }, [isOpen, list, repeat]);

  const close = useCallback((restoreFocus: boolean) => {
    setIsOpen(false);
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  }, []);

  const select = useCallback(
    (value: number | null) => {
      onChange(Number(value));
      close(true);
    },
    [close, onChange]
  );

  const onMenuKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      switch (event.key) {
        case 'ArrowDown':
        case 'ArrowUp':
        case 'Home':
        case 'End': {
          event.preventDefault();
          const current = optionRefs.current.findIndex(
            (option) => option === document.activeElement
          );
          if (event.key === 'Home') {
            focusOption(0);
          } else if (event.key === 'End') {
            focusOption(list.length - 1);
          } else if (current < 0) {
            focusOption(event.key === 'ArrowDown' ? 0 : list.length - 1);
          } else {
            focusOption(current + (event.key === 'ArrowDown' ? 1 : -1));
          }
          break;
        }
        case 'Escape':
          event.preventDefault();
          event.stopPropagation();
          close(true);
          break;
        case 'Tab':
          // Return focus to the trigger first so the browser's default Tab
          // handling advances from there once the menu unmounts.
          close(true);
          break;
        default:
          break;
      }
    },
    [close, focusOption, list.length]
  );

  return (
    <div
      ref={ref}
      className={clsx(
        'border rounded-[8px] justify-center flex items-center relative h-[36px] lg:h-[44px] text-[13px] lg:text-[15px] font-[600] select-none',
        isOpen ? 'border-[#2B5CD3]' : 'border-newTextColor/10',
      )}
    >
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-controls={isOpen ? menuId : undefined}
        onClick={() => setIsOpen((open) => !open)}
        onKeyDown={(event) => {
          if (!isOpen && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
            event.preventDefault();
            setIsOpen(true);
          }
        }}
        className="px-[12px] lg:px-[16px] justify-center flex gap-[8px] items-center h-full select-none flex-1 cursor-pointer bg-transparent border-0 text-textColor rounded-[8px] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-btnPrimary/60"
      >
        <RepeatIcon aria-hidden="true" />
        <span>
          {repeat
            ? t('repeat_post_every_label_value', 'Repeat: {{interval}}', {
                interval: everyLabel || '',
              })
            : t('repeat_post_every', 'Repeat: Never')}
        </span>
        <DropdownArrowIcon rotated={isOpen} aria-hidden="true" />
      </button>
      {isOpen && (
        <div
          id={menuId}
          role="menu"
          aria-label={t('repeat_interval', 'Repeat interval')}
          tabIndex={-1}
          onKeyDown={onMenuKeyDown}
          className="z-300 absolute start-0 bottom-full w-[240px] bg-newBgColorInner p-[12px] menu-shadow translate-y-[-10px] flex flex-col"
        >
          {list.map((p, index) => (
            <button
              type="button"
              role="menuitemradio"
              aria-checked={isSelected(p.value, repeat)}
              ref={(element) => {
                optionRefs.current[index] = element;
              }}
              onClick={() => select(p.value)}
              key={p.label}
              className="h-[40px] py-[8px] px-[20px] mx-[-12px] hover:bg-newBgColor text-start flex items-center bg-transparent border-0 text-textColor cursor-pointer focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-btnPrimary/60"
            >
              {p.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
};
