'use client';
import { storageGet, storageRemove, storageSet } from '@postmill-ai/frontend/lib/safe-storage';

import Script from 'next/script';
import { FC, useEffect } from 'react';
import { useUser } from '@postmill-ai/frontend/components/layout/user.context';
import { useVariables } from '@postmill-ai/react/helpers/variable.context';

export const TrialTracker: FC = () => {
  const user = useUser();
  const { googleAdsId, googleAdsTrialTracking } = useVariables();
  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      !user?.id ||
      // @ts-expect-error
      !window.gtag ||
      !googleAdsId ||
      !googleAdsTrialTracking
    )
      return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('onboarding') !== 'true') return;
    const key = `gtm_start_trial_${user?.id}`;
    if (storageGet(localStorage, key)) return;
    storageSet(localStorage, key, '1');
    // @ts-expect-error
    gtag('event', 'conversion', {
      send_to: `${googleAdsId}/${googleAdsTrialTracking}`,
      transaction_id: user.id,
    });
  }, [user, googleAdsId, googleAdsTrialTracking]);
  return null;
};

export const GoogleTagManagerComponent: FC<{ gtmId?: string }> = ({
  gtmId,
}) => {
  if (!gtmId) {
    return null;
  }
  return (
    <>
      <Script src="/g.js" strategy="afterInteractive" />

      <Script id="google-ads-gtag" strategy="afterInteractive">
        {`
    window.dataLayer = window.dataLayer || [];
    function gtag(){dataLayer.push(arguments);}
    gtag('js', new Date());
    gtag('config', '${gtmId}');
  `}
      </Script>
    </>
  );
};
