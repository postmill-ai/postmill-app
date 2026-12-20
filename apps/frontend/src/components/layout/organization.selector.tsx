'use client';

import React, {
  FC,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import useSWR from 'swr';
import { useUser } from '@postmill-ai/frontend/components/layout/user.context';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useLeaveOrganization } from '@postmill-ai/frontend/components/layout/use-leave-organization';
import { Button } from '@postmill-ai/react/form/button';
import clsx from 'clsx';
export const OrganizationSelector: FC<{ asOpenSelect?: boolean }> = ({
  asOpenSelect,
}) => {
  const fetch = useFetch();
  const user = useUser();
  const t = useT();
  const { leave, leaving } = useLeaveOrganization();
  const load = useCallback(async () => {
    return await (await fetch('/user/organizations')).json();
  }, [fetch]);
  const { isLoading, data } = useSWR('organizations', load, {
    revalidateIfStale: false,
    revalidateOnFocus: false,
    refreshWhenOffline: false,
    refreshWhenHidden: false,
    revalidateOnReconnect: false,
  });
  // `/user/organizations` can resolve to a NON-array (e.g. an error body when
  // the endpoint 500s — `.json()` yields `{statusCode,...}`). `data?.find` /
  // `data?.filter` throw on a non-array, and because this selector lives in the
  // global top bar that uncaught throw crashes the whole React tree → every
  // page "loads then flashes to white". Always coerce to an array first.
  const orgs: any[] = Array.isArray(data) ? data : [];
  const [open, setOpen] = useState(false);
  // Desktop reveals the list on hover as well as on click/keyboard. Keeping the
  // two states separate means a click can close a hover-opened menu, and a
  // keyboard-opened menu stays open when the pointer happens to leave.
  const [hovered, setHovered] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const initialFocus = useRef<'first' | 'last'>('first');
  const menuId = useId();
  const labelId = useId();

  const changeOrg = useCallback(
    async (org: { name: string; id: string }) => {
      setOpen(false);
      setHovered(false);
      await fetch('/user/change-org', {
        method: 'POST',
        body: JSON.stringify({
          id: org.id,
        }),
      });
      window.location.reload();
    },
    [fetch]
  );

  useEffect(() => {
    if (!open) return;
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') || []
    );
    (
      initialFocus.current === 'first' ? items[0] : items[items.length - 1]
    )?.focus();
    const onDown = (e: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        setOpen(false);
        setHovered(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        setHovered(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const onMenuKeyDown = (e: React.KeyboardEvent) => {
    // Tab closes without preventDefault: items are tabIndex={-1}, so focus
    // falls through to the next control instead of the open menu overlaying it.
    if (e.key === 'Tab') {
      setOpen(false);
      setHovered(false);
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') || []
    );
    if (!items.length) return;
    const current = items.indexOf(document.activeElement as HTMLElement);
    const next =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? items.length - 1
          : e.key === 'ArrowDown'
            ? (current + 1 + items.length) % items.length
            : (current - 1 + items.length) % items.length;
    items[next]?.focus();
  };

  // Keep the switcher visible for single-org members too: it now hosts the
  // self-service "Leave organization" action (KAN-1566).
  if (isLoading || orgs.length === 0) {
    return null;
  }

  const leaveLabel = leaving
    ? t('leaving_organization', 'Leaving organization…')
    : t('leave_organization', 'Leave organization');
  const listVisible = asOpenSelect || open || hovered;
  const hasOrganizationsToSwitch = orgs.length > 1;

  return (
    <>
      <div
        ref={containerRef}
        className={clsx('hover:text-newTextColor text-[12px]', !asOpenSelect && 'relative')}
        onMouseEnter={asOpenSelect ? undefined : () => setHovered(true)}
        onMouseLeave={asOpenSelect ? undefined : () => setHovered(false)}
      >
        {asOpenSelect && hasOrganizationsToSwitch && (
          <div
            id={labelId}
            className="bg-btnPrimary text-white flex! relative! max-w-[500px] mx-auto py-[12px] px-[12px]"
          >
            {t('select_organization', 'Select organization')}
          </div>
        )}
        {!asOpenSelect && (
          <button
            ref={triggerRef}
            type="button"
            aria-label={t('select_organization', 'Select organization')}
            aria-haspopup="menu"
            aria-expanded={open}
            aria-controls={listVisible ? menuId : undefined}
            onClick={() => {
              initialFocus.current = 'first';
              setHovered(false);
              setOpen((value) => !value);
            }}
            onKeyDown={(e) => {
              if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
              e.preventDefault();
              initialFocus.current = e.key === 'ArrowDown' ? 'first' : 'last';
              setHovered(false);
              setOpen(true);
            }}
            className="flex items-center rounded-[6px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-btnPrimary focus-visible:ring-offset-2 focus-visible:ring-offset-newBgColor"
          >
            <svg
              aria-hidden="true"
              focusable="false"
              className={user?.tier?.current === 'STARTER' ? 'animate-bounce drop-shadow-glow': ''}
              width="24"
              height="24"
              viewBox="0 0 26 26"
              fill="none"
              xmlns="http://www.w3.org/2000/svg"
            >
              <path
                d="M13 0.25C10.4783 0.25 8.01321 0.997774 5.91648 2.39876C3.81976 3.79975 2.18556 5.79103 1.22054 8.12079C0.255524 10.4505 0.00303191 13.0141 0.494993 15.4874C0.986955 17.9607 2.20127 20.2325 3.98439 22.0156C5.76751 23.7987 8.03935 25.0131 10.5126 25.505C12.9859 25.997 15.5495 25.7445 17.8792 24.7795C20.209 23.8144 22.2003 22.1802 23.6012 20.0835C25.0022 17.9868 25.75 15.5217 25.75 13C25.746 9.61971 24.4015 6.379 22.0112 3.98877C19.621 1.59854 16.3803 0.25397 13 0.25ZM5.93001 21.75C6.66349 20.5303 7.70003 19.5212 8.93889 18.8206C10.1777 18.12 11.5768 17.7518 13 17.7518C14.4232 17.7518 15.8223 18.12 17.0611 18.8206C18.3 19.5212 19.3365 20.5303 20.07 21.75C18.0705 23.3714 15.5743 24.2563 13 24.2563C10.4257 24.2563 7.92955 23.3714 5.93001 21.75ZM8.75001 12C8.75001 11.1594 8.99926 10.3377 9.46626 9.63883C9.93326 8.93992 10.597 8.39518 11.3736 8.07351C12.1502 7.75184 13.0047 7.66768 13.8291 7.83166C14.6536 7.99565 15.4108 8.40042 16.0052 8.9948C16.5996 9.58917 17.0044 10.3464 17.1683 11.1709C17.3323 11.9953 17.2482 12.8498 16.9265 13.6264C16.6048 14.403 16.0601 15.0668 15.3612 15.5337C14.6623 16.0007 13.8406 16.25 13 16.25C11.8728 16.25 10.7918 15.8022 9.9948 15.0052C9.19777 14.2082 8.75001 13.1272 8.75001 12ZM21.1888 20.705C20.0103 18.8727 18.2489 17.4908 16.1888 16.7825C17.216 16.0983 17.9959 15.1016 18.413 13.9399C18.8301 12.7783 18.8623 11.5132 18.5049 10.3318C18.1475 9.15035 17.4194 8.11531 16.4282 7.37968C15.4371 6.64404 14.2356 6.24686 13.0013 6.24686C11.767 6.24686 10.5654 6.64404 9.57429 7.37968C8.58316 8.11531 7.85505 9.15035 7.49762 10.3318C7.14019 11.5132 7.17241 12.7783 7.58952 13.9399C8.00662 15.1016 8.78647 16.0983 9.81376 16.7825C7.75358 17.4908 5.99217 18.8727 4.81376 20.705C3.30729 19.1064 2.30179 17.1017 1.92131 14.9382C1.54082 12.7748 1.80201 10.5474 2.67264 8.53066C3.54327 6.51396 4.98524 4.79624 6.82066 3.58946C8.65609 2.38267 10.8046 1.7396 13.0013 1.7396C15.1979 1.7396 17.3464 2.38267 19.1818 3.58946C21.0173 4.79624 22.4592 6.51396 23.3299 8.53066C24.2005 10.5474 24.4617 12.7748 24.0812 14.9382C23.7007 17.1017 22.6952 19.1064 21.1888 20.705Z"
                fill="currentColor"
              />
            </svg>
          </button>
        )}
        {listVisible && (
          <div
            id={menuId}
            ref={menuRef}
            role={asOpenSelect ? 'group' : 'menu'}
            aria-labelledby={asOpenSelect ? labelId : undefined}
            aria-label={
              asOpenSelect ? undefined : t('select_organization', 'Select organization')
            }
            tabIndex={asOpenSelect ? undefined : -1}
            onKeyDown={asOpenSelect ? undefined : onMenuKeyDown}
            className={clsx(
              'py-[12px] px-[12px] bg-newBgColorInner border border-newTableBorder gap-[12px] flex-col',
              asOpenSelect
                ? 'relative max-w-[500px] mx-auto mb-[10px] flex'
                : 'flex absolute top-full end-0 z-50 rounded-[8px] shadow-lg',
            )}
          >
            {hasOrganizationsToSwitch &&
              orgs.map((org: { name: string; id: string }) => (
                <button
                  key={org.id}
                  type="button"
                  role={asOpenSelect ? undefined : 'menuitem'}
                  tabIndex={asOpenSelect ? undefined : -1}
                  onClick={() => changeOrg(org)}
                  className="text-start rounded-[6px] px-[4px] py-[2px] text-textColor hover:text-textColor hover:bg-boxHover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-btnPrimary cursor-pointer"
                >
                  {org.name}
                </button>
              ))}
            {asOpenSelect ? (
              <div
                className={clsx(
                  hasOrganizationsToSwitch && 'border-t border-newTableBorder pt-[10px]'
                )}
              >
                <Button
                  secondary
                  size="compact"
                  onClick={leave}
                  disabled={leaving}
                  className="w-full justify-start text-dangerText"
                  innerClassName="justify-start"
                >
                  {leaveLabel}
                </Button>
              </div>
            ) : (
              <>
                {hasOrganizationsToSwitch && (
                  <div
                    className="h-px bg-newTableBorder my-[4px]"
                    aria-hidden="true"
                  />
                )}
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  disabled={leaving}
                  onClick={() => {
                    setOpen(false);
                    setHovered(false);
                    if (!leaving) leave();
                  }}
                  className="text-start rounded-[6px] px-[4px] py-[2px] text-dangerText hover:text-dangerText hover:bg-boxHover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-btnPrimary cursor-pointer disabled:opacity-50"
                >
                  {leaveLabel}
                </button>
              </>
            )}
          </div>
        )}
      </div>
      {!asOpenSelect && <div className="w-px h-[20px] bg-blockSeparator" />}
    </>
  );
};
