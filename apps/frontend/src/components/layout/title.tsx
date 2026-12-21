'use client';

import { usePathname } from 'next/navigation';
import { useMemo } from 'react';
import { useMenuItem } from '@postmill-ai/frontend/components/layout/top.menu';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
export const Title = () => {
  const path = usePathname();
  const { all: menuItems } = useMenuItem();
  const t = useT();
  const currentTitle = useMemo(() => {
    const menuTitle = menuItems.find((item) => path.indexOf(item.path) > -1)?.name;
    if (menuTitle) return menuTitle;
    // Pages reached from the bell and the account menu aren't in the left
    // rail, which left the top bar blank on them.
    if (path.startsWith('/notifications')) return t('notifications', 'Notifications');
    if (path.startsWith('/user/me')) return t('profile', 'Profile');
    return undefined;
  }, [path, menuItems, t]);

  return <h1 className="text-headingTitle">{currentTitle}</h1>;
};
