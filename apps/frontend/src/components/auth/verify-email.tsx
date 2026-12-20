'use client';

import React, { useCallback, useState } from 'react';
import Link from 'next/link';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { Button } from '@postmill-ai/react/form/button';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

type VerifyState = 'idle' | 'loading' | 'verified' | 'invalid';

export function VerifyEmail({ code }: { code: string }) {
  const t = useT();
  const fetch = useFetch();
  const [state, setState] = useState<VerifyState>('idle');

  const submit = useCallback(async () => {
    setState('loading');
    try {
      const response = await fetch('/auth/verify-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      });
      const result = response.ok
        ? await response.json().catch(() => null)
        : null;
      setState(result?.verified === true ? 'verified' : 'invalid');
    } catch {
      setState('invalid');
    }
  }, [code, fetch]);

  return (
    <div className="flex flex-col flex-1">
      <div>
        <h1 className="text-3xl font-bold text-start mb-4 cursor-pointer">
          {t('verify_your_email', 'Verify your email')}
        </h1>
      </div>

      {state === 'verified' ? (
        <>
          <p role="status" className="text-textColor">
            {t(
              'email_verified_success',
              'Your email address is verified. You can close this tab and return to your account.'
            )}
          </p>
          <p className="mt-4 text-sm">
            <Link href="/user/me/security" className="underline cursor-pointer">
              {t('go_to_account_settings', 'Go to account settings')}
            </Link>
          </p>
        </>
      ) : state === 'invalid' ? (
        <>
          <p role="alert" className="text-red-400 text-[13px]">
            {t(
              'email_verification_link_invalid',
              'This verification link is invalid or has expired.'
            )}
          </p>
          <p className="mt-4 text-sm">
            <Link href="/user/me/security" className="underline cursor-pointer">
              {t('request_new_verification_link', 'Request a new link')}
            </Link>
          </p>
        </>
      ) : (
        <>
          <p className="text-textColor">
            {t(
              'confirm_your_email_address',
              'Confirm this address for your Postmill account.'
            )}
          </p>
          <div className="mt-6">
            <Button
              type="button"
              loading={state === 'loading'}
              disabled={state === 'loading'}
              onClick={submit}
              className="rounded-[10px] h-[52px]! w-full"
            >
              {t('verify_email_address', 'Verify email address')}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
