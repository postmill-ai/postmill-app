'use client';

import React, { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@postmill-ai/react/form/button';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { SETTINGS_DEFAULT_PATH } from '@postmill-ai/frontend/components/settings/settings-paths';
import { EmptyState } from '@postmill-ai/frontend/components/ui/empty-state';

// Route-level guard for tier/permission-gated settings sections. The old SettingsPopup
// render-guarded these tabs (`{tab === 'webhooks' && user?.tier?.webhooks && <Webhooks/>}`),
// so a user without the entitlement saw nothing even via a deep-link. With each section now a
// real route, the nav hides the link but the URL is still reachable — this restores parity by
// redirecting a denied user to the default section.
//
// `allow` is tri-state: `undefined` = still resolving (render nothing, don't redirect — avoids
// a flash / premature bounce while user/permissions load), `true` = render, `false` = redirect.
//
// `error` turns a permission-fetch failure (allow still `undefined` because no data was ever
// obtained) into a clear retry state instead of a permanently blank section. SWR keeps its
// automatic retries running behind it; a resolved denial still takes the `false` redirect.
export const SettingsGate: React.FC<{
  allow: boolean | undefined;
  error?: boolean;
  onRetry?: () => void;
  children: React.ReactNode;
}> = ({ allow, error = false, onRetry, children }) => {
  const router = useRouter();
  const t = useT();
  useEffect(() => {
    if (allow === false) router.replace(SETTINGS_DEFAULT_PATH);
  }, [allow, router]);
  if (allow === true) return <>{children}</>;
  if (error && allow === undefined) {
    return (
      <EmptyState
        title={t('permissions_load_failed_title', "We couldn't verify your access")}
        description={t(
          'permissions_load_failed_description',
          'Your permissions could not be loaded. Check your connection and try again.'
        )}
        action={
          onRetry ? (
            <Button onClick={onRetry}>{t('retry', 'Retry')}</Button>
          ) : undefined
        }
      />
    );
  }
  return null;
};
