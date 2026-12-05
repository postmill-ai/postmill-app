'use client';

import React, { useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { Button } from '@postmill-ai/react/form/button';
import { signalTemplateStorePairing, type TemplateStorePairingResult } from './use-template-store-pairing';

export const TemplateStoreCallback = () => {
  const fetch = useFetch();
  const router = useRouter();
  const params = useSearchParams();
  const t = useT();
  const started = useRef(false);
  const [result, setResult] = useState<TemplateStorePairingResult | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (started.current) return;
    const state = params.get('state');
    if (!state) {
      setFailed(true);
      return;
    }
    started.current = true;
    (async () => {
      try {
        const response = await fetch('/template-store/pairing/complete', {
          method: 'POST',
          body: JSON.stringify({
            state,
            code: params.get('code') || undefined,
            error: params.get('error') || undefined,
            errorDescription: params.get('error_description') || undefined,
          }),
        });
        if (!response.ok) throw new Error('Pairing failed');
        const next = await response.json() as TemplateStorePairingResult;
        setResult(next);
        signalTemplateStorePairing(next);
        window.history.replaceState({}, '', '/settings/templates/callback');
        if (window.opener && window.opener !== window) {
          window.close();
        } else if (next.paired) {
          window.setTimeout(() => router.replace(next.returnTo || '/settings/templates'), 700);
        }
      } catch {
        setFailed(true);
      }
    })();
  }, [fetch, params, router]);

  const wrongOrganization = result?.reason === 'organization_mismatch';
  const denied = result && !result.paired;

  return (
    <div className="min-h-[55vh] flex items-center justify-center p-[20px]">
      <section className="w-full max-w-[520px] rounded-[12px] border border-newTableBorder bg-newBgColorInner p-[28px] text-center" aria-live="polite">
        {!result && !failed && (
          <>
            <div className="mx-auto w-[32px] h-[32px] rounded-full border-[3px] border-newTableBorder border-t-btnPrimary animate-spin" aria-hidden="true" />
            <h1 className="mt-[20px] text-[21px] font-[650] text-textColor">{t('template_store_callback_loading', 'Finishing your store connection…')}</h1>
            <p className="mt-[8px] text-[13px] leading-[1.6] text-newTableText">{t('template_store_callback_loading_description', 'Keep this window open while Postmill verifies the organization and publishing grant.')}</p>
          </>
        )}
        {result?.paired && (
          <>
            <div className="mx-auto w-[42px] h-[42px] rounded-full bg-(--positive)/10 text-(--positive) flex items-center justify-center text-[22px]" aria-hidden="true">✓</div>
            <h1 className="mt-[18px] text-[22px] font-[650] text-textColor">{t('template_store_callback_success', 'Store connected')}</h1>
            <p className="mt-[8px] text-[13px] text-newTableText">{t('template_store_callback_success_description', '{{account}} can now receive design submissions from this workspace.', { account: result.accountName })}</p>
          </>
        )}
        {denied && (
          <>
            <h1 className="text-[22px] font-[650] text-textColor">
              {wrongOrganization ? t('template_store_wrong_org_title', 'The store is signed in for another workspace') : t('template_store_denied_title', 'Connection not approved')}
            </h1>
            <p className="mt-[10px] text-[13px] leading-[1.65] text-newTableText">
              {wrongOrganization
                ? t('template_store_callback_wrong_org', 'Sign out of the store, return to this Postmill workspace, and start Connect again. The store has no organization switcher; the workspace used at Postmill ID sign-in decides the store organization.')
                : t('template_store_denied_description', 'Nothing was connected. You can try again, or sign out of the store first if you used another workspace.')}
            </p>
            <div className="mt-[20px] flex flex-wrap justify-center gap-[10px]">
              <a href={`${result.storeOrigin}/auth/logout`} target="_blank" rel="noreferrer" className="inline-flex h-[40px] items-center rounded-[8px] border border-newTableBorder bg-btnSimple px-[16px] text-[13px] text-btnText hover:bg-boxHover">{t('template_store_open_signout', 'Open store sign-out')}</a>
              <Button onClick={() => router.replace('/settings/templates')}>{t('template_store_return_settings', 'Return to connection settings')}</Button>
            </div>
          </>
        )}
        {failed && (
          <>
            <h1 className="text-[22px] font-[650] text-textColor">{t('template_store_callback_failed', 'Could not finish the connection')}</h1>
            <p className="mt-[10px] text-[13px] leading-[1.65] text-newTableText">{t('template_store_callback_failed_description', 'The authorization code or one-time state may have expired. Return to settings and start Connect again.')}</p>
            <Button className="mt-[20px]" onClick={() => router.replace('/settings/templates')}>{t('template_store_return_settings', 'Return to connection settings')}</Button>
          </>
        )}
      </section>
    </div>
  );
};
