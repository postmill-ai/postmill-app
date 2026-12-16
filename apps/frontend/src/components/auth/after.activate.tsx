'use client';

import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { LoadingComponent } from '@postmill-ai/frontend/components/layout/loading';
import { useParams } from 'next/navigation';
import Link from 'next/link';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import useCookie from 'react-use-cookie';
import useSWR from 'swr';

export const AfterActivate = () => {
  const fetch = useFetch();
  const params = useParams();
  const t = useT();
  const [datafast_visitor_id] = useCookie('datafast_visitor_id');

  const { data, isLoading } = useSWR(
    params.code ? ['activate', params.code, datafast_visitor_id] : null,
    async (key: [string, string, string]) => {
      const [, code, visitor] = key;
      const { can, reason } = await (
        await fetch(`/auth/activate`, {
          method: 'POST',
          body: JSON.stringify({
            code,
            datafast_visitor_id: visitor,
          }),
          headers: {
            'Content-Type': 'application/json',
          },
        })
      ).json();
      return { can, reason };
    },
    {
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
    }
  );

  if (isLoading || !data || data.can !== false) {
    return <LoadingComponent />;
  }

  if (data.reason === 'invalid') {
    return (
      <>
        {t(
          'invalid_activation_link',
          'This activation link is invalid or has expired. Please request a new one.'
        )}
        <br />
        <Link href="/auth/activate" className="underline">
          {t('resend_activation_email', 'Resend Activation Email')}
        </Link>
      </>
    );
  }

  return (
    <>
      {t('user_already_activated', 'This user is already activated,')}
      <br />
      <Link href="/auth/login" className="underline">
        {t(
          'click_here_to_go_back_to_login',
          'Click here to go back to login'
        )}
      </Link>
    </>
  );
};
