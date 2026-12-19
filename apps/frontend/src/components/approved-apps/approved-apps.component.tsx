'use client';

import { FC, Fragment, useCallback } from 'react';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import useSWR from 'swr';
import { Button } from '@postmill-ai/react/form/button';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { deleteDialog } from '@postmill-ai/react/helpers/delete.dialog';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { formatDateForLanguage } from '@postmill-ai/frontend/components/dashboard/dayjs-locale';

const useApprovedApps = () => {
  const fetch = useFetch();
  const load = useCallback(async () => {
    return (await fetch('/user/approved-apps')).json();
  }, [fetch]);
  return useSWR('approved-apps', load, {
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    revalidateIfStale: false,
  });
};

const useFederationGrants = () => {
  const fetch = useFetch();
  const load = useCallback(async () => {
    return (await fetch('/user/approved-apps/federation')).json();
  }, [fetch]);
  return useSWR('approved-apps-federation', load, {
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    revalidateIfStale: false,
  });
};

export const ApprovedAppsComponent: FC = () => {
  const fetch = useFetch();
  const toaster = useToaster();
  const t = useT();
  const { data: apps, mutate } = useApprovedApps();
  const { data: federationGrants, mutate: mutateFederation } =
    useFederationGrants();

  const revokeFederationGrant = useCallback(
    (grant: any) => async () => {
      if (
        await deleteDialog(
          t(
            'are_you_sure_revoke_access',
            'Are you sure you want to revoke access for {{name}}?',
            { name: grant.client?.name, interpolation: { escapeValue: false } }
          )
        )
      ) {
        try {
          await fetch(`/user/approved-apps/federation/${grant.id}`, {
            method: 'DELETE',
          });
          toaster.show(
            t('access_revoked', 'Access revoked successfully'),
            'success'
          );
          mutateFederation();
        } catch {
          toaster.show(t('failed_to_revoke', 'Failed to revoke access'), 'warning');
        }
      }
    },
    [fetch, mutateFederation, t, toaster]
  );

  const revokeApp = useCallback(
    (app: any) => async () => {
      if (
        await deleteDialog(
          t(
            'are_you_sure_revoke_access',
            'Are you sure you want to revoke access for {{name}}?',
            { name: app.oauthApp?.name, interpolation: { escapeValue: false } }
          )
        )
      ) {
        try {
          await fetch(`/user/approved-apps/${app.id}`, {
            method: 'DELETE',
          });
          toaster.show(
            t('access_revoked', 'Access revoked successfully'),
            'success'
          );
          mutate();
        } catch {
          toaster.show(t('failed_to_revoke', 'Failed to revoke access'), 'warning');
        }
      }
    },
    [fetch, mutate, t, toaster]
  );

  if (apps === undefined) {
    return null;
  }

  return (
    <div className="flex flex-col gap-[20px]">
      <div className="bg-newBgColorInner border-newTableBorder border rounded-[12px] p-[24px]">
        {!apps?.length ? (
          <div className="text-newTableText">
            {t('no_approved_apps', 'No approved apps yet.')}
          </div>
        ) : (
          <div className="flex flex-col gap-[16px]">
            {apps.map((app: any) => (
              <div
                key={app.id}
                className="flex items-center justify-between p-[12px] border border-newTableBorder rounded-[4px]"
              >
                <div className="flex items-center gap-[12px]">
                  {app.oauthApp?.picture?.path ? (
                    // eslint-disable-next-line @next/next/no-img-element -- external OAuth app logo
                    <img
                      src={app.oauthApp.picture.path}
                      alt={app.oauthApp.name}
                      className="w-[40px] h-[40px] rounded-full object-cover"
                    />
                  ) : (
                    <div className="w-[40px] h-[40px] rounded-full bg-newTableHeader flex items-center justify-center text-newTableText">
                      {app.oauthApp?.name?.[0]?.toUpperCase() || '?'}
                    </div>
                  )}
                  <div>
                    <div className="text-[14px] font-bold">
                      {app.oauthApp?.name}
                    </div>
                    {app.oauthApp?.description && (
                      <div className="text-newTableText text-[12px]">
                        {app.oauthApp.description}
                      </div>
                    )}
                    <div className="text-newTableText text-[12px]">
                      {t('authorized_on', 'Authorized on')}{' '}
                      {formatDateForLanguage(app.createdAt, t('approved_app_date_format', 'MMM D, YYYY'))}
                    </div>
                  </div>
                </div>
                <Button onClick={revokeApp(app)}>
                  {t('revoke', 'Revoke')}
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>

      {!!federationGrants?.length && (
        <div className="bg-newBgColorInner border-newTableBorder border rounded-[12px] p-[24px]">
          <div className="text-[16px] font-bold mb-[16px]">
            {t('postmill_id_signins', 'Postmill ID sign-ins')}
          </div>
          <div className="flex flex-col gap-[16px]">
            {federationGrants.map((grant: any) => (
              <div
                key={grant.id}
                className="flex items-center justify-between p-[12px] border border-newTableBorder rounded-[4px]"
              >
                <div className="flex items-center gap-[12px]">
                  <div className="w-[40px] h-[40px] rounded-full bg-newTableHeader flex items-center justify-center text-newTableText">
                    {grant.client?.name?.[0]?.toUpperCase() || 'P'}
                  </div>
                  <div>
                    <div className="text-[14px] font-bold">
                      {grant.client?.name}
                    </div>
                    <div className="text-newTableText text-[12px]">
                      {t('signed_in_with_org', 'Organization: {{name}}', {
                        name: grant.organization?.name,
                        interpolation: { escapeValue: false },
                      })}
                    </div>
                    <div className="text-newTableText text-[12px]">
                      {t('authorized_on', 'Authorized on')}{' '}
                      {formatDateForLanguage(grant.createdAt, t('approved_app_date_format', 'MMM D, YYYY'))}
                    </div>
                  </div>
                </div>
                <Button onClick={revokeFederationGrant(grant)}>
                  {t('revoke', 'Revoke')}
                </Button>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
