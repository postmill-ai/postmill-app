import React from 'react';
import { ArrowUpRightIcon } from '@postmill-ai/frontend/components/ui/icons';
import type { SettingsNavItem } from '@postmill-ai/frontend/components/settings/settings-nav.config';
import type { useT } from '@postmill-ai/react/translation/get.transation.service.client';

type Translator = ReturnType<typeof useT>;

export const settingsNavLabel = (item: SettingsNavItem, t: Translator) =>
  t(item.labelKey, item.labelDefault);

export const settingsNavAccessibleLabel = (item: SettingsNavItem, t: Translator) => {
  const label = settingsNavLabel(item, t);
  return item.external
    ? t('settings_nav_external_aria', '{{label}} (leaves Settings)', { label })
    : label;
};

export const SettingsNavExternalLabel: React.FC<{
  item: SettingsNavItem;
  t: Translator;
}> = ({ item, t }) => (
  <span className="flex min-w-0 flex-col gap-[2px]">
    <span className="flex items-center gap-[4px]">
      <span className="truncate">{settingsNavLabel(item, t)}</span>
      <ArrowUpRightIcon
        size={12}
        className="shrink-0 text-newTableText"
        aria-hidden="true"
        data-slot="settings-nav-external-icon"
      />
    </span>
    <span className="text-[10px] font-[400] leading-[1.25] text-newTableText">
      {t('settings_nav_external_hint', 'Opens {{label}}', {
        label: settingsNavLabel(item, t),
      })}
    </span>
  </span>
);
