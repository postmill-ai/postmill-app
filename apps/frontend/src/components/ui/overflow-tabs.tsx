'use client';

import React, {
  FC,
  Fragment,
  KeyboardEvent,
  ReactNode,
  useEffect,
  useRef,
} from 'react';
import Link from 'next/link';
import clsx from 'clsx';
import { KebabMenu, KebabMenuItem } from '@postmill-ai/frontend/components/ui/kebab-menu';

/**
 * One horizontal tab/chip bar for the whole app.
 *
 * Every bar used to overflow on mobile by hiding its tail behind a scrollbar
 * that is itself hidden by CSS — on /analytics two tabs were clipped with no
 * affordance at all, and the /settings and /media strips pushed 1000-1500px of
 * items off-screen. By default, below `mobile:` (≤1025px) this shows three items
 * inline and folds the rest into a ⋮ menu; at desktop widths everything stays
 * inline. Container-aware bars use their own inline size instead, so a narrow
 * docked panel folds even on a wide viewport.
 *
 * The split is pure CSS rather than a `matchMedia` hook, so it is SSR-safe and
 * can't flash or mismatch on hydration. `display:none` also removes the
 * desktop-only copies from the a11y tree, so no tab is ever announced twice.
 *
 * TESTING NOTE: jsdom loads no Tailwind, so the responsive classes do nothing
 * there and BOTH copies are queryable. Assert against `data-overflow-slot` (or
 * the pure `splitOverflowItems` below) rather than visibility — do not "fix" a
 * spec by mocking matchMedia, the component deliberately doesn't use it.
 */

export interface OverflowTabItem {
  key: string;
  label: ReactNode;
  ariaLabel?: string;
  /** Stable tab id, used by a tabpanel's aria-labelledby. */
  id?: string;
  /** Associated tabpanel id. */
  panelId?: string;
  icon?: ReactNode;
  /** Renders a `Link` (navigation strips). Mutually exclusive with `onClick`. */
  href?: string;
  onClick?: () => void;
  /** Already-translated group label; groups the item in the overflow menu. */
  section?: string;
}

export interface OverflowTabsProps {
  items: OverflowTabItem[];
  activeKey?: string;
  onSelect?: (key: string) => void;
  /** Underline tabs (analytics, campaigns), rounded pills (nav strips), or the studio outline. */
  variant?: 'underline' | 'pill' | 'outline';
  /**
   * `tabs` switches a panel in place (role=tablist/tab); `nav` navigates
   * (aria-current="page"). These bars are genuinely both, and the roles have
   * been inconsistent — `SubmenuStrip` put role="tab" on Links that navigate.
   */
  semantics?: 'tabs' | 'nav' | 'toolbar';
  /** Accessible name for the ⋮ trigger. */
  ariaLabel: string;
  /** Accessible name for the tablist/navigation itself. */
  listAriaLabel?: string;
  /**
   * Replace the default item rendering (bars with a bespoke selected style).
   * `className` already carries the responsive-hide class — a bespoke look must
   * compose it (or use `hiddenOnOverflow`), or its overflow items would stay
   * visible in the folded layout and defeat the whole component.
   *
   * For `semantics="tabs"` also spread `tabProps` onto the element that carries
   * `role="tab"` — it supplies the roving tab stop, arrow/Home/End handling and
   * the marker used to move focus after selection.
   */
  renderItem?: (
    item: OverflowTabItem,
    state: {
      active: boolean;
      className: string;
      hiddenOnOverflow: boolean;
      slotProps: { 'data-overflow-slot': string; className: string };
      tabProps: {
        'data-overflow-tab-key': string;
        onKeyDown?: (event: KeyboardEvent<HTMLButtonElement>) => void;
        tabIndex?: number;
      };
    }
  ) => ReactNode;
  /**
   * The host is already mobile-only (`SubmenuStrip`), so skip the desktop-only
   * inline copies entirely — for the 47-item media strip that is 44 DOM nodes
   * that could never be seen.
   */
  mobileOnly?: boolean;
  /** Fold according to this bar's width instead of the viewport width. */
  containerAware?: boolean;
  /** Let pill items wrap onto additional rows instead of scrolling sideways. */
  wrap?: boolean;
  /**
   * Render `section` as an inline label in the row, not just as a heading in the
   * ⋮ menu.
   *
   * Off by default: the settings and media nav rails use `section` purely to
   * group their overflow menus, and would sprout labels they were never
   * designed around. The media picker opts in so its bar can say "Stock:" once
   * instead of prefixing five tabs with it.
   */
  showSectionLabels?: boolean;
  /** Cap desktop inline items; mobile keeps its independent three-item limit. */
  maxVisible?: number;
  className?: string;
  /**
   * Extra classes for the scrolling track. Use vertical padding (and a matching
   * negative margin to keep the bar's height) when an item renders a control
   * that overhangs the track's top or bottom edge and would otherwise be
   * clipped by `overflow-y-hidden` — e.g. the composer's channel remove badge.
   */
  trackClassName?: string;
}

/** How many items stay inline in the folded layout. */
export const VISIBLE_ON_MOBILE = 3;

/**
 * The first three items — except that the active item always takes the last
 * slot when it would otherwise be hidden. Without this you land on
 * `/analytics?tab=usage` and see three tabs, none of them selected.
 */
export const splitOverflowItems = (
  items: OverflowTabItem[],
  activeKey?: string,
  visibleCount = VISIBLE_ON_MOBILE,
): { visible: OverflowTabItem[]; overflow: OverflowTabItem[] } => {
  if (items.length <= visibleCount) return { visible: items, overflow: [] };

  const head = items.slice(0, visibleCount);
  const tail = items.slice(visibleCount);
  const activeIsHidden = !!activeKey && tail.some((i) => i.key === activeKey);
  if (!activeIsHidden) return { visible: head, overflow: tail };

  const active = tail.find((i) => i.key === activeKey)!;
  return {
    visible: [...head.slice(0, visibleCount - 1), active],
    overflow: items.filter((i) => i.key !== active.key).slice(visibleCount - 1),
  };
};

/** Section headers are emitted whenever the group changes, as in the nav rails. */
const toMenuItems = (
  items: OverflowTabItem[],
  select: (item: OverflowTabItem) => void
): KebabMenuItem[] =>
  items.flatMap((item, i) => {
    const entry: KebabMenuItem = item.href
      ? { label: item.label, ariaLabel: item.ariaLabel, href: item.href }
      : { label: item.label, ariaLabel: item.ariaLabel, onClick: () => select(item) };
    const startsSection = !!item.section && item.section !== items[i - 1]?.section;
    return startsSection ? [{ header: item.section }, entry] : [entry];
  });

export const OverflowTabs: FC<OverflowTabsProps> = ({
  items,
  activeKey,
  onSelect,
  variant = 'underline',
  semantics = 'tabs',
  ariaLabel,
  listAriaLabel,
  renderItem,
  mobileOnly,
  containerAware = false,
  wrap = false,
  showSectionLabels,
  maxVisible,
  className,
  trackClassName,
}) => {
  const { visible, overflow } = splitOverflowItems(items, activeKey);
  const desktop = splitOverflowItems(items, activeKey, maxVisible);
  const collapseOnDesktop =
    maxVisible !== undefined && desktop.overflow.length > 0;
  const visibleKeys = new Set(visible.map((i) => i.key));
  const desktopVisibleKeys = new Set(desktop.visible.map((i) => i.key));
  const overflowMenuClass = containerAware
    ? 'hidden @max-[1025px]:flex'
    : 'hidden mobile:flex';
  const trackRef = useRef<HTMLDivElement>(null);
  const tabbableKey = items.some((item) => item.key === activeKey)
    ? activeKey
    : items[0]?.key;

  const select = (item: OverflowTabItem) => {
    item.onClick?.();
    onSelect?.(item.key);
  };

  // The rendered tab elements are the source of truth for focus: custom
  // `renderItem` output may put the keyboard props on a nested element, and a
  // ref map registered during render trips the React compiler's refs rule.
  const findTab = (key: string) =>
    Array.from(
      trackRef.current?.querySelectorAll<HTMLButtonElement>('[data-overflow-tab-key]') ?? []
    ).find((tab) => tab.dataset.overflowTabKey === key);

  const onTabKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    item: OverflowTabItem
  ) => {
    const currentIndex = items.findIndex((candidate) => candidate.key === item.key);
    let nextIndex: number | undefined;
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % items.length;
    if (event.key === 'ArrowLeft') {
      nextIndex = (currentIndex - 1 + items.length) % items.length;
    }
    if (event.key === 'Home') nextIndex = 0;
    if (event.key === 'End') nextIndex = items.length - 1;
    if (nextIndex === undefined) return;

    event.preventDefault();
    const next = items[nextIndex];
    // Use the event target rather than the track ref: this handler is handed to
    // custom renderers through `tabProps`, where the React compiler cannot see
    // it as a DOM event prop.
    const track = event.currentTarget.closest<HTMLElement>('[data-slot="tabs-track"]');
    select(next);
    const nextTab = Array.from(
      track?.querySelectorAll<HTMLButtonElement>('[data-overflow-tab-key]') ?? []
    ).find((tab) => tab.dataset.overflowTabKey === next.key);
    nextTab?.focus();
    // A tab hidden by the responsive fold cannot take focus until the active
    // item is pulled into a visible slot. Mark the DOM and retry in the effect
    // after the activeKey render that makes it visible.
    if (track && nextTab && document.activeElement !== nextTab) {
      track.dataset.pendingFocus = next.key;
    }
  };

  useEffect(() => {
    if (!activeKey) return;
    const tab = findTab(activeKey);
    const track = trackRef.current;
    if (!tab || !track) return;
    if (track.dataset.pendingFocus === activeKey) {
      tab.focus();
      delete track.dataset.pendingFocus;
    }

    const tabRect = tab.getBoundingClientRect();
    const trackRect = track.getBoundingClientRect();
    if (tabRect.left < trackRect.left) {
      track.scrollLeft += tabRect.left - trackRect.left;
    } else if (tabRect.right > trackRect.right) {
      track.scrollLeft += tabRect.right - trackRect.right;
    }
  }, [activeKey]);

  // The focus ring is carried over from analytics — it was the only bar that had one.
  const focusRing =
    'focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-designerAccent/60';

  const itemClass = (active: boolean) => {
    if (variant === 'underline') {
      return clsx(
        'px-[16px] py-[10px] text-[14px] font-[500] whitespace-nowrap border-b-2 -mb-px transition-colors',
        focusRing,
        active
          ? 'border-btnPrimary text-textColor'
          : 'border-transparent text-newTableText hover:text-textColor'
      );
    }
    if (variant === 'outline') {
      return clsx(
        'flex items-center gap-[6px] shrink-0 px-[12px] h-[34px] rounded-[8px] text-[13px] whitespace-nowrap border transition-all',
        focusRing,
        active
          ? 'bg-[#2B5CD3]/20 text-textColor border-transparent'
          : 'border-studioBorder text-newTextColor/70 hover:bg-boxHover hover:text-textColor hover:border-[#2B5CD3]'
      );
    }
    return clsx(
      'flex items-center gap-[8px] shrink-0 px-[14px] py-[8px] rounded-full text-[13px] font-[600] whitespace-nowrap transition-colors border',
      focusRing,
      active
        ? 'bg-btnPrimary text-white border-btnPrimary'
        : 'bg-transparent text-textColor/70 border-newTableBorder hover:text-textColor'
    );
  };

  const hiddenClass = (item: OverflowTabItem) => {
    const hideOnMobile = !visibleKeys.has(item.key);
    const hideOnDesktop =
      collapseOnDesktop && !desktopVisibleKeys.has(item.key);
    const mobileHiddenClass = containerAware
      ? '@max-[1025px]:hidden'
      : 'mobile:hidden';
    const desktopHiddenClass = containerAware
      ? 'hidden @max-[1025px]:flex'
      : 'hidden mobile:flex';
    return hideOnMobile && hideOnDesktop
      ? 'hidden'
      : hideOnMobile
        ? mobileHiddenClass
        : hideOnDesktop
          ? desktopHiddenClass
          : '';
  };

  const renderOne = (item: OverflowTabItem) => {
    const active = item.key === activeKey;
    const hideOnOverflow = !visibleKeys.has(item.key);
    const itemHiddenClass = hiddenClass(item);
    const cls = clsx(itemClass(active), itemHiddenClass);
    const tabProps = {
      'data-overflow-tab-key': item.key,
      onKeyDown:
        semantics === 'tabs'
          ? (event: KeyboardEvent<HTMLButtonElement>) => onTabKeyDown(event, item)
          : undefined,
      tabIndex: semantics === 'tabs' ? (item.key === tabbableKey ? 0 : -1) : undefined,
    };
    if (renderItem) {
      return (
        <Fragment key={item.key}>
          {renderItem(item, {
            active,
            className: cls,
            hiddenOnOverflow: hideOnOverflow,
            slotProps: {
              'data-overflow-slot': hideOnOverflow ? 'desktop-only' : 'inline',
              className: itemHiddenClass,
            },
            tabProps,
          })}
        </Fragment>
      );
    }

    const inner = (
      <>
        {item.icon && (
          <span className="w-[16px] h-[16px] flex items-center justify-center shrink-0">
            {item.icon}
          </span>
        )}
        <span>{item.label}</span>
      </>
    );
    const a11y =
      semantics === 'tabs'
        ? {
            role: 'tab' as const,
            'aria-selected': active,
            'aria-controls': item.panelId,
            id: item.id,
          }
        : semantics === 'toolbar'
          ? { 'aria-pressed': active }
          : { 'aria-current': active ? ('page' as const) : undefined };
    // jsdom renders both copies (no CSS), so specs need this to tell them apart.
    const slot = { 'data-overflow-slot': hideOnOverflow ? 'desktop-only' : 'inline' };

    return item.href ? (
      <Link
        key={item.key}
        href={item.href}
        aria-label={item.ariaLabel}
        className={cls}
        {...a11y}
        {...slot}
      >
        {inner}
      </Link>
    ) : (
      <button
        key={item.key}
        type="button"
        aria-label={item.ariaLabel}
        onClick={() => select(item)}
        className={cls}
        {...a11y}
        {...slot}
        {...tabProps}
      >
        {inner}
      </button>
    );
  };

  return (
    <div
      className={clsx(
        'flex items-stretch',
        containerAware && '@container',
        variant === 'underline' && 'border-b border-newTableBorder',
        className
      )}
    >
      {/*
        role="tablist" belongs to the scrolling track, never the wrapper — the
        kebab is a role="menu", which is not a valid child of a tablist. Keeping
        it outside also stops the popup being clipped by overflow-x.
        The default track stays scrollable as a safety valve: three long
        translated labels can still exceed a 390px row. Wrapping pills opt out.
      */}
      <div
        ref={trackRef}
        className={clsx(
          'flex-1',
          wrap
            ? 'min-w-0 overflow-visible'
            : 'overflow-x-auto overflow-y-hidden scrollbar-none [&::-webkit-scrollbar]:hidden',
          trackClassName
        )}
        data-slot="tabs-track"
        {...(semantics === 'tabs'
          ? { role: 'tablist' as const, 'aria-label': listAriaLabel }
          : semantics === 'toolbar'
            ? { role: 'group' as const, 'aria-label': listAriaLabel }
            : { role: 'navigation' as const, 'aria-label': listAriaLabel })}
      >
        {/*
          Rendered in the ORIGINAL order with the overflow responsively hidden,
          not as "visible then overflow" — otherwise pulling the active item
          forward would visibly reshuffle the tab order in the expanded layout,
          where every item is inline.
        */}
        <div
          role="presentation"
          className={clsx(
            // Underlined tabs sit edge to edge; bordered pills and outline
            // tabs need room between them or their borders run together.
            'flex items-center',
            variant === 'underline' ? 'gap-[2px]' : 'gap-[6px]',
            wrap ? 'min-w-0 flex-wrap' : 'min-w-max'
          )}
        >
          {(mobileOnly ? visible : items).map((item, i, list) => {
            // A run of items sharing a `section` gets one inline label at its
            // head, so the bar says "Stock:" once instead of every tab
            // repeating it. Mirrors what `toMenuItems` does for the ⋮ menu.
            const startsSection =
              !!showSectionLabels && !!item.section && item.section !== list[i - 1]?.section;
            const tab = renderOne(item);
            if (!startsSection) return tab;
            return (
              <Fragment key={`section-${item.section}-${item.key}`}>
                <span
                  aria-hidden="true"
                  data-slot="tabs-section"
                  className={clsx(
                    'shrink-0 whitespace-nowrap text-[12px] font-[600] text-newTextColor/50 ps-[10px] pe-[4px]',
                    // The label belongs to the items after it; when they are all
                    // desktop-only it must hide with them.
                    hiddenClass(item)
                  )}
                >
                  {item.section}:
                </span>
                {tab}
              </Fragment>
            );
          })}
        </div>
      </div>
      {!collapseOnDesktop && overflow.length > 0 && (
        <div className={clsx(overflowMenuClass, 'items-center shrink-0 ps-[8px]')}>
          {/* No `active` tint and no radio semantics: the active item is always
              pulled into the visible three, so the menu never holds it. */}
          <KebabMenu ariaLabel={ariaLabel} align="right" items={toMenuItems(overflow, select)} />
        </div>
      )}
      {collapseOnDesktop && (
        <>
          {overflow.length > 0 && (
            <div className="hidden mobile:flex items-center shrink-0 ps-[8px]">
              <KebabMenu ariaLabel={ariaLabel} align="right" items={toMenuItems(overflow, select)} />
            </div>
          )}
          {desktop.overflow.length > 0 && (
            <div className="flex mobile:hidden items-center shrink-0 ps-[8px]">
              <KebabMenu
                ariaLabel={ariaLabel}
                align="right"
                items={toMenuItems(desktop.overflow, select)}
              />
            </div>
          )}
        </>
      )}
    </div>
  );
};
