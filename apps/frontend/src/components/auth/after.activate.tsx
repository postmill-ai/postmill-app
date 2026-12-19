'use client';

import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useParams } from 'next/navigation';
import Link from 'next/link';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import useCookie from 'react-use-cookie';
import { useMemo, useState } from 'react';
import { FormProvider, SubmitHandler, useForm } from 'react-hook-form';
import { classValidatorResolver } from '@hookform/resolvers/class-validator';
import { ActivateUserDto } from '@postmill-ai/nestjs-libraries/dtos/auth/activate.user.dto';
import { Button } from '@postmill-ai/react/form/button';
import { Input } from '@postmill-ai/react/form/input';

type Inputs = {
  code: string;
  password: string;
  repeatPassword: string;
};

export const AfterActivate = () => {
  const fetch = useFetch();
  const params = useParams<{ code: string }>();
  const t = useT();
  const [datafast_visitor_id] = useCookie('datafast_visitor_id');
  const [loading, setLoading] = useState(false);
  const [failureReason, setFailureReason] = useState<string | null>(null);
  const code = Array.isArray(params.code) ? params.code[0] : params.code;
  const resolver = useMemo(() => {
    return classValidatorResolver(ActivateUserDto);
  }, []);
  const form = useForm<Inputs>({
    resolver,
    mode: 'onChange',
    defaultValues: {
      code,
    },
  });

  const onSubmit: SubmitHandler<Inputs> = async (data) => {
    setLoading(true);
    setFailureReason(null);
    let activated = false;

    try {
      const response = await fetch('/auth/activate', {
        method: 'POST',
        body: JSON.stringify({
          ...data,
          datafast_visitor_id,
        }),
        headers: {
          'Content-Type': 'application/json',
        },
      });
      const result = response.ok
        ? await response.json().catch(() => null)
        : null;

      if (result?.can === false) {
        setFailureReason(result.reason ?? 'invalid');
        return;
      }
      if (result?.can !== true) {
        setFailureReason('request_failed');
        return;
      }
      activated = true;
      // A successful activation sets the auth cookie and an `onboarding`
      // header; the layout navigates to /dashboard for us, so keep the button
      // busy until that happens.
    } catch {
      setFailureReason('request_failed');
    } finally {
      if (!activated) {
        setLoading(false);
      }
    }
  };

  return (
    <FormProvider {...form}>
      <form
        method="post"
        onSubmit={form.handleSubmit(onSubmit)}
        className="flex flex-col flex-1"
      >
        <input type="hidden" {...form.register('code')} />
        <div>
          <h1 className="text-3xl font-bold text-start mb-4 cursor-pointer">
            {t('activate_your_account', 'Activate your account')}
          </h1>
        </div>
        <div className="space-y-2 text-textColor">
          <p>{t('set_password_to_activate', 'Choose a password to activate your account.')}</p>
          <p className="text-sm text-textColor">
            {t(
              'activation_replaces_previous_password',
              'This replaces any password set before activation.'
            )}
          </p>
        </div>

        {failureReason && (
          <div className="text-red-400 text-[13px] mt-4" role="alert">
            {failureReason === 'already_activated' ? (
              <>
                {t('user_already_activated', 'This user is already activated,')}{' '}
                <Link href="/auth/login" className="underline">
                  {t(
                    'click_here_to_go_back_to_login',
                    'Click here to go back to login'
                  )}
                </Link>
              </>
            ) : failureReason === 'request_failed' ? (
              t('error_occurred', 'An error occurred. Please try again.')
            ) : (
              <>
                {t(
                  'invalid_activation_link',
                  'This activation link is invalid or has expired. Please request a new one.'
                )}{' '}
                <Link href="/auth/activate" className="underline">
                  {t('resend_activation_email', 'Resend Activation Email')}
                </Link>
              </>
            )}
          </div>
        )}

        <div className="space-y-4 text-textColor mt-6">
          <Input
            label="New Password"
            translationKey="label_new_password"
            {...form.register('password')}
            type="password"
            autoComplete="new-password"
            placeholder={t('label_password', 'Password')}
          />
          <Input
            label="Repeat Password"
            translationKey="label_repeat_password"
            {...form.register('repeatPassword')}
            type="password"
            autoComplete="new-password"
            placeholder={t('label_repeat_password', 'Repeat Password')}
          />
        </div>

        <div className="text-center mt-6">
          <div className="w-full flex">
            <Button
              type="submit"
              className="flex-1 rounded-[10px] h-[52px]!"
              loading={loading}
              disabled={loading}
            >
              {t('activate', 'Activate')}
            </Button>
          </div>
          <p className="mt-4 text-sm">
            <Link href="/auth/login" className="underline cursor-pointer">
              {t('go_back_to_login', 'Go back to login')}
            </Link>
          </p>
        </div>
      </form>
    </FormProvider>
  );
};
