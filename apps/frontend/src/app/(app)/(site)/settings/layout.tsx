'use client';

import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import clsx from 'clsx';
import { useUser } from '@postmill-ai/frontend/components/layout/user.context';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { useVariables } from '@postmill-ai/react/helpers/variable.context';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useSidebarCollapse } from '@postmill-ai/frontend/components/layout/use-sidebar-collapse';
import { LogoutComponent } from '@postmill-ai/frontend/components/layout/logout.component';
import { SubmenuStrip } from '@postmill-ai/frontend/components/new-layout/submenu-strip';
import { ArrowUpRightIcon } from '@postmill-ai/frontend/components/ui/icons';
import {
  SettingsNavExternalLabel,
  settingsNavAccessibleLabel,
  settingsNavLabel,
} from '@postmill-ai/frontend/components/settings/settings-nav-label';
import {
  SETTINGS_NAV,
  canAccessSettingsItem,
  visibleSettingsNav,
  type SettingsNavItem,
} from '@postmill-ai/frontend/components/settings/settings-nav.config';

// Settings shell: the collapsible left rail + the page header, shared across every
// /settings/* route. Replaces the old single-page SettingsPopup tab switcher — each rail
// item is now a real <Link> and the active item follows usePathname (mirrors media/layout.tsx).
export default function SettingsLayout({ children }: { children: React.ReactNode }) {
  const t = useT();
  const user = useUser();
  const permissions = usePermissions();
  const { isGeneral, billingEnabled } = useVariables();
  const url = useSearchParams();
  const pathname = usePathname();
  const router = useRouter();
  const { collapsed, toggle } = useSidebarCollapse('settings:sidebar-collapsed');
  const navScrollRef = useRef<HTMLDivElement>(null);
  const [showNavOverflow, setShowNavOverflow] = useState(false);

  const updateNavOverflow = useCallback(() => {
    const element = navScrollRef.current;
    if (!element) return;

    const remaining =
      element.scrollHeight - element.clientHeight - element.scrollTop;
    setShowNavOverflow(
      element.scrollHeight > element.clientHeight && remaining > 1
    );
  }, []);

  const showLogout = !url.get('onboarding') || user?.tier?.current === 'STARTER';

  const items = useMemo(
    () => visibleSettingsNav({ user, permissions, isGeneral, billingEnabled, showLogout }, t),
    [user, permissions, isGeneral, billingEnabled, showLogout, t]
  );

  // Gate each section by its own permission instead of requiring settings:read
  // for the whole shell. A role can legitimately hold channels:manage (Editors)
  // without any settings permission; it must still be able to open Channels.
  // The requested section is looked up in the full nav (not just `items`) so a
  // deep link to a section the role cannot open gets the no-access state.
  const requestedItem = SETTINGS_NAV.find(
    (item) => item.href !== '/campaigns' && pathname.startsWith(item.href)
  );
  const settingsDenied =
    permissions.isResolved &&
    (items.length === 0 ||
      (requestedItem !== undefined &&
        !canAccessSettingsItem(
          { user, permissions, isGeneral, billingEnabled, showLogout },
          requestedItem
        )));

  useEffect(() => {
    const frame = requestAnimationFrame(updateNavOverflow);
    const element = navScrollRef.current;
    if (!element || typeof ResizeObserver === 'undefined') {
      return () => cancelAnimationFrame(frame);
    }

    const observer = new ResizeObserver(updateNavOverflow);
    observer.observe(element);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [collapsed, items, updateNavOverflow]);

  const isActive = (item: SettingsNavItem) => pathname.startsWith(item.href);
  const activeItem = items.find(isActive);

  if (settingsDenied) {
    return (
      <div className="bg-newBgColorInner flex-1 flex flex-col items-center justify-center p-[40px] gap-[12px]">
        <div className="text-[20px] font-[600]">
          {t('settings_no_access_title', 'No access to settings')}
        </div>
        <div className="text-[14px] text-newTableText text-center max-w-[420px]">
          {t(
            'settings_no_access_description',
            'Your role does not include access to organization settings. Ask an organization admin if you need it.'
          )}
        </div>
        <a href="/dashboard" className="text-[14px] text-btnPrimaryAccent hover:underline">
          {t('back_to_dashboard', 'Back to dashboard')}
        </a>
      </div>
    );
  }

  // Section labels were passed raw ("Workspace"), so the mobile strip showed
  // them untranslated while the desktop rail translated them.
  const sectionLabel = (section?: string) =>
    !section
      ? undefined
      : section === 'Workspace'
        ? t('settings_section_workspace', 'Workspace')
        : section === 'Automation'
          ? t('settings_section_automation', 'Automation')
          : t('settings_section_developer', 'Developer');

  const stripItems = items.map((item) => {
    const label = settingsNavLabel(item, t);
    return {
      label,
      labelContent: item.external ? <SettingsNavExternalLabel item={item} t={t} /> : undefined,
      ariaLabel: item.external ? settingsNavAccessibleLabel(item, t) : undefined,
      icon: item.icon,
      section: sectionLabel(item.section),
      active: isActive(item),
      // A real href, not router.push: in the overflow menu these become links, so
      // middle-click and open-in-new-tab work for all 14 destinations.
      href: item.href,
    };
  });

  return (
    <>
      {/* Desktop side rail (collapsible). Hidden on mobile — replaced by the strip. */}
      <div
        className={clsx(
          'mobile:hidden bg-newBgColorInner flex flex-col transition-all p-[20px] h-[calc(100vh-104px)] mobile:h-auto min-h-0',
          collapsed ? 'w-[76px]' : 'w-[260px]'
        )}
      >
        <div
          className={clsx(
            'flex items-center mb-[12px] h-[24px]',
            collapsed ? 'justify-center' : 'justify-end'
          )}
        >
          <button
            type="button"
            onClick={toggle}
            aria-label={collapsed ? t('expand_menu', 'Expand menu') : t('collapse_menu', 'Collapse menu')}
            title={collapsed ? t('expand_menu', 'Expand menu') : t('collapse_menu', 'Collapse menu')}
            className="w-[24px] h-[24px] flex items-center justify-center rounded-[6px] text-newTableText hover:text-textColor hover:bg-boxHover transition-colors"
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
              className={clsx('transition-transform', collapsed && 'rotate-180')}
            >
              <path d="M15 18l-6-6 6-6" />
            </svg>
          </button>
        </div>
        <div className="relative flex-1 min-h-0">
          <div
            ref={navScrollRef}
            data-testid="settings-nav-scroll"
            onScroll={updateNavOverflow}
            className="flex h-full min-h-0 flex-col gap-[2px] overflow-y-auto scrollbar scrollbar-thumb-newTableText scrollbar-track-transparent"
          >
            {(() => {
              const elements: React.ReactNode[] = [];
              let currentSection = '';
              items.forEach((item) => {
                if (item.section && item.section !== currentSection) {
                  currentSection = item.section;
                  const sectionKey =
                    item.section === 'Workspace'
                      ? 'settings_section_workspace'
                      : item.section === 'Automation'
                        ? 'settings_section_automation'
                        : 'settings_section_developer';
                  const sectionDefault = item.section;
                  elements.push(
                    <div
                      key={`section-${item.section}`}
                      className={clsx(
                        'text-[10px] font-semibold text-newTableText uppercase tracking-wider px-[4px] mt-[8px] mb-[2px]',
                        collapsed && 'hidden'
                      )}
                    >
                      {t(sectionKey, sectionDefault)}
                    </div>
                  );
                }
                const active = isActive(item);
                const label = settingsNavLabel(item, t);
                const accessibleLabel = settingsNavAccessibleLabel(item, t);
                elements.push(
                  <Link
                    href={item.href}
                    key={item.key}
                    title={accessibleLabel}
                    aria-label={item.external ? accessibleLabel : undefined}
                    aria-current={active ? 'page' : undefined}
                    className={clsx(
                      'group/rail relative w-full text-start flex items-center gap-[10px] rounded-e-[6px] text-[13px] text-textColor transition-colors',
                      collapsed ? 'justify-center px-[8px] py-[10px]' : 'ps-[10px] pe-[12px] py-[8px]',
                      active ? 'bg-boxHover' : 'hover:bg-boxHover'
                    )}
                  >
                    <span
                      className={clsx(
                        'absolute start-0 top-1/2 -translate-y-1/2 h-[18px] w-[3px] rounded-e-[2px] bg-btnPrimary transition-opacity',
                        active ? 'opacity-100' : 'opacity-0 group-hover/rail:opacity-100',
                        collapsed && 'hidden'
                      )}
                    />
                    <span className="relative w-[18px] h-[18px] flex items-center justify-center shrink-0">
                      {item.icon}
                      {collapsed && item.external && (
                        <ArrowUpRightIcon
                          size={10}
                          className="absolute end-[-6px] top-[-6px] rounded-full bg-newBgColorInner text-newTableText"
                          aria-hidden="true"
                          data-slot="settings-nav-external-icon"
                        />
                      )}
                    </span>
                    {!collapsed && (
                      <span className="min-w-0 flex-1">
                        {item.external ? (
                          <SettingsNavExternalLabel item={item} t={t} />
                        ) : (
                          <span className="block truncate">{label}</span>
                        )}
                      </span>
                    )}
                  </Link>
                );
              });
              return elements;
            })()}
          </div>
          {showNavOverflow && (
            <div
              data-testid="settings-nav-overflow-fade"
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 bottom-0 h-[48px] bg-linear-to-t from-newBgColorInner via-newBgColorInner/90 to-transparent"
            />
          )}
        </div>
        <div className="shrink-0">
          {showLogout && (
            <div
              className={clsx(
                'mt-[12px] flex border-t border-newSep pt-[12px]',
                collapsed && 'justify-center'
              )}
            >
              <LogoutComponent isIcon={collapsed} />
            </div>
          )}
        </div>
      </div>

      <div className="bg-newBgColorInner flex-1 flex-col flex min-w-0 mobile:p-0 p-[20px] gap-[12px] h-[calc(100vh-104px)] mobile:h-auto min-h-0 overflow-y-auto mobile:overflow-visible">
        <SubmenuStrip
          ariaLabel={t('settings_sections_aria', 'Settings sections')}
          overflowLabel={t('more_settings_sections', 'More settings')}
          items={stripItems}
        />
        <div className="flex flex-col gap-[12px] mobile:p-[16px]">
          <div className="w-full mx-auto gap-[24px] flex flex-col relative rounded-[4px]">
            {activeItem && (
              <div className="flex flex-col gap-[4px]">
                <h2 className="text-[20px] font-semibold text-textColor">
                  {t(activeItem.labelKey, activeItem.labelDefault)}
                </h2>
                <p className="text-[13px] text-newTableText">
                  {t(activeItem.descKey, activeItem.descDefault)}
                </p>
              </div>
            )}
            {children}
          </div>
        </div>
      </div>
    </>
  );
}
