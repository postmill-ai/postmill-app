'use client';

import React, { FC, useCallback, useState } from 'react';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { Button } from '@postmill-ai/react/form/button';
import { useUser } from '@postmill-ai/frontend/components/layout/user.context';
import { isPlaceholderLoginEmail } from '@postmill-ai/nestjs-libraries/database/prisma/users/email-verification';

export const EmailVerificationComponent: FC = () => {
  const t = useT();
  const fetch = useFetch();
  const user = useUser();
  const [loading, setLoading] = useState(false);
  const [sent, setSent] = useState(false);
  const [locallyVerified, setLocallyVerified] = useState(false);
  const [error, setError] = useState('');

  const send = useCallback(async () => {
    setError('');
    setLoading(true);
    try {
      const response = await fetch('/user/email-verification', {
        method: 'POST',
      });
      const result = response.ok
        ? await response.json().catch(() => null)
        : null;
      if (response.ok && result?.alreadyVerified) {
        setLocallyVerified(true);
        setSent(false);
        return;
      }
      if (!response.ok || !result?.sent) {
        const body = response.ok
          ? null
          : await response.json().catch(() => null);
        setError(
          body?.message ||
            t(
              'verification_email_failed',
              'Could not send the verification email. Please try again.'
            )
        );
        return;
      }
      setSent(true);
    } catch {
      setError(
        t(
          'verification_email_failed',
          'Could not send the verification email. Please try again.'
        )
      );
    } finally {
      setLoading(false);
    }
  }, [fetch, t]);

  if (!user) {
    return null;
  }

  const email = user.email || '';
  const verified = user.emailVerified === true || locallyVerified;
  const verifiable = !!email && !isPlaceholderLoginEmail(email);

  return (
    <div className="bg-newBgColorInner border-newTableBorder border rounded-[12px] p-[24px] mt-[16px] flex flex-col gap-[24px]">
      <div className="flex items-center justify-between gap-[12px]">
        <h4 className="text-[16px] font-[600]">
          {t('email_verification', 'Email verification')}
        </h4>
        <span
          className={
            verified
              ? 'text-[11px] font-[500] text-green bg-green/10 px-[8px] py-[2px] rounded-full'
              : 'text-[11px] font-[500] text-amber-700 dark:text-amber-300 bg-amber-500/10 px-[8px] py-[2px] rounded-full'
          }
        >
          {verified
            ? t('verified', 'Verified')
            : t('not_verified', 'Not verified')}
        </span>
      </div>

      <div className="flex flex-col gap-[6px]">
        <p className="text-[13px] text-textColor break-all">{email}</p>
        <p className="text-[12px] text-newTableText">
          {verified
            ? t(
                'email_verified_description',
                'This address is confirmed for your account.'
              )
            : verifiable
              ? t(
                  'email_not_verified_description',
                  'Confirm this address with a link sent to your inbox.'
                )
              : t(
                  'email_placeholder_description',
                  'This account uses a placeholder address that cannot receive email, so it cannot be verified.'
                )}
        </p>
      </div>

      {!verified && verifiable && (
        <div className="flex flex-col gap-[8px]">
          {sent ? (
            <p role="status" className="text-[13px] text-green-700 dark:text-green-400">
              {t(
                'verification_email_sent',
                'Verification email sent. Check your inbox for the link.'
              )}
            </p>
          ) : (
            <Button
              type="button"
              loading={loading}
              disabled={loading}
              onClick={send}
              className="w-fit"
            >
              {t('send_verification_email', 'Send verification email')}
            </Button>
          )}
        </div>
      )}

      {error && (
        <p role="alert" className="text-[13px] text-red-500">
          {error}
        </p>
      )}
    </div>
  );
};

export default EmailVerificationComponent;
