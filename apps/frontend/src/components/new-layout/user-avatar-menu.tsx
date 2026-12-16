'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { useUser } from '@postmill-ai/frontend/components/layout/user.context';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useVariables } from '@postmill-ai/react/helpers/variable.context';
import { deleteDialog } from '@postmill-ai/react/helpers/delete.dialog';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { visibleSettingsNav } from '@postmill-ai/frontend/components/settings/settings-nav.config';
import SafeImage from '@postmill-ai/react/helpers/safe.image';
import { LanguageMenuRow } from '@postmill-ai/frontend/components/layout/language.component';
import { StreakComponent } from '@postmill-ai/frontend/components/layout/streak.component';
import { OrganizationSelector } from '@postmill-ai/frontend/components/layout/organization.selector';
import { ChromeExtensionComponent } from '@postmill-ai/frontend/components/layout/chrome.extension.component';
import { AttachToFeedbackIcon } from '@postmill-ai/frontend/components/new-layout/sentry.feedback.component';
import { useGuidedTour } from '@postmill-ai/frontend/components/guided-tour/provider';

const ModeComponent = dynamic(
  () => import('@postmill-ai/frontend/components/layout/mode.component'),
  { ssr: false }
);

export const UserAvatarMenu = () => {
  const user = useUser();
  const t = useT();
  const permissions = usePermissions();
  const fetch = useFetch();
  const { isSecured, isGeneral, billingEnabled } = useVariables();
  const { canReplay, replayTour } = useGuidedTour();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  // Same flow as LogoutComponent: confirm, revoke the server session (secured
  // deployments), then hit /auth/logout (proxy clears the cookie). The old
  // href="/logout" pointed at a route that doesn't exist.
  const logout = useCallback(async () => {
    if (
      await deleteDialog(
        t('are_you_sure_you_want_to_logout', 'Are you sure you want to logout?'),
        t('yes_logout', 'Yes logout')
      )
    ) {
      setOpen(false);
      if (isSecured) {
        await fetch('/user/logout', { method: 'POST' });
      }
      window.location.href = '/auth/logout';
    }
  }, [fetch, isSecured, t]);
  // Hide Settings only when the role cannot open any settings section — an
  // Editor may only have Channels (channels:manage), not settings:read.
  // Shown optimistically while permissions load; backend 403s backstop.
  const showSettings =
    !permissions.isResolved ||
    visibleSettingsNav(
      { user, permissions, isGeneral, billingEnabled, showLogout: true },
      t
    ).length > 0;

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    if (open) {
      document.addEventListener('mousedown', handleClickOutside);
      return () => document.removeEventListener('mousedown', handleClickOutside);
    }
  }, [open]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // Escape unmounts the focused menu row, so put focus back on the trigger
      // instead of letting it fall to <body> and losing the keyboard user's place.
      setOpen(false);
      triggerRef.current?.focus();
    };
    if (open) {
      document.addEventListener('keydown', handleKeyDown);
      return () => document.removeEventListener('keydown', handleKeyDown);
    }
  }, [open]);

  if (!user) return null;

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        ref={triggerRef}
        onClick={() => setOpen(!open)}
        data-tour="account-menu"
        aria-expanded={open}
        aria-haspopup={true}
        aria-label={t('account_menu', 'Account menu')}
        className="flex items-center gap-[8px] rounded-[8px] hover:text-newTextColor focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-btnPrimary"
      >
        {user.profile?.avatarUrl || user.profile?.picture?.path ? (
          <SafeImage
            src={user.profile?.avatarUrl || user.profile?.picture?.path || ''}
            alt=""
            className="w-[28px] h-[28px] rounded-full object-cover border border-newTableBorder"
          />
        ) : (
          <div className="w-[28px] h-[28px] rounded-full bg-btnPrimary flex items-center justify-center text-white text-[12px] font-[600]">
            {(user.profile?.name || user.email || '?')[0].toUpperCase()}
          </div>
        )}
      </button>
      {open && (
        <div className="absolute right-0 top-[36px] w-[200px] mobile:w-[260px] bg-newBgColorInner border border-newTableBorder rounded-[8px] shadow-lg z-300 py-[4px]" role="menu">
          <div className="px-[14px] py-[8px] border-b border-newTableBorder">
            <div className="text-[13px] font-[600] text-textColor truncate">
              {user.profile?.name || user.email}
            </div>
            {user.email && (
              <div className="text-[11px] text-textColor/60 truncate">
                {user.email}
              </div>
            )}
          </div>
          {/* Secondary utilities live here on mobile (hidden on desktop, where
              they sit in the top bar). */}
          <div className="mobile:block hidden px-[14px] py-[10px] border-b border-newTableBorder text-textItemBlur">
            <div className="flex items-center gap-[18px] flex-wrap">
              <StreakComponent />
              <div className="hover:text-newTextColor flex items-center justify-center">
                <ModeComponent />
              </div>
              <div className="flex items-center justify-center empty:hidden">
                <AttachToFeedbackIcon />
              </div>
              <div className="flex items-center justify-center empty:hidden">
                <ChromeExtensionComponent />
              </div>
            </div>
            <div className="mt-[10px] empty:hidden">
              <OrganizationSelector asOpenSelect={true} />
            </div>
          </div>
          <a
            href="/user/me"
            role="menuitem"
            className="block px-[14px] py-[8px] text-[13px] text-textColor hover:bg-boxHover"
          >
            {t('profile', 'Profile')}
          </a>
          {showSettings && (
            <a
              href="/settings"
              role="menuitem"
              className="block px-[14px] py-[8px] text-[13px] text-textColor hover:bg-boxHover"
            >
              {t('settings', 'Settings')}
            </a>
          )}
          <LanguageMenuRow onOpen={() => setOpen(false)} />
          <div role="presentation" className="mt-[4px] border-t border-newTableBorder pt-[4px]">
            <div className="px-[14px] py-[6px] text-[11px] font-[600] text-newTableText">
              {t('help', 'Help')}
            </div>
            {canReplay && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  requestAnimationFrame(() => {
                    ref.current?.querySelector<HTMLButtonElement>('button')?.focus();
                    replayTour();
                  });
                }}
                className="block w-full px-[14px] py-[8px] text-start text-[13px] text-textColor hover:bg-boxHover"
              >
                {t('replay_this_pages_tour', "Replay this page's tour")}
              </button>
            )}
          </div>
          <a
            href="https://docs.postmill.ai"
            target="_blank"
            rel="noopener noreferrer"
            role="menuitem"
            className="block px-[14px] py-[8px] text-[13px] text-textColor hover:bg-boxHover"
          >
            {t('documentation', 'Documentation')}
          </a>
          <button
            type="button"
            onClick={logout}
            role="menuitem"
            className="block w-full text-left px-[14px] py-[8px] text-[13px] text-red-500 hover:bg-boxHover bg-transparent border-none cursor-pointer"
          >
            {t('logout', 'Logout')}
          </button>
        </div>
      )}
    </div>
  );
};
