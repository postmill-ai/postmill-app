'use client';

import React, { useEffect } from 'react';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { Button } from '@postmill-ai/react/form/button';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { PageHeader } from '@postmill-ai/frontend/components/ui/page-header';
import { LoadingComponent } from '@postmill-ai/frontend/components/layout/loading';
import { useDecisionModal } from '@postmill-ai/frontend/components/layout/new-modal';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { useTemplateStoreStatus } from './use-template-store-status';
import { useTemplateStorePairing } from './use-template-store-pairing';

const StoreMark = () => (
  <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M4 9v10a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1V9" />
    <path d="M3 9l2-5h14l2 5c0 1.7-1.3 3-3 3a3 3 0 0 1-3-3 3 3 0 0 1-6 0 3 3 0 0 1-6 0Z" />
    <path d="M9 20v-5h6v5" />
  </svg>
);

const Scope = ({ label }: { label: string }) => (
  <span className="inline-flex items-center gap-[7px] text-[13px] text-newTableText">
    <span className="w-[5px] h-[5px] rounded-full bg-(--positive) shrink-0" aria-hidden="true" />
    {label}
  </span>
);

export const TemplateStoreTab = () => {
  const t = useT();
  const fetch = useFetch();
  const permissions = usePermissions();
  const decision = useDecisionModal();
  const { data, error, isLoading, mutate } = useTemplateStoreStatus();
  const pairing = useTemplateStorePairing();
  const [disconnecting, setDisconnecting] = React.useState(false);
  const [disconnectError, setDisconnectError] = React.useState('');
  const canManage = !permissions.isResolved || permissions.hasPermission('organization', 'update');

  useEffect(() => {
    if (pairing.result?.paired) void mutate();
  }, [pairing.result, mutate]);

  const connect = () => pairing.start('/settings/templates');
  const disconnect = async () => {
    const approved = await decision.open({
      title: t('template_store_disconnect_title', 'Disconnect Postmill Templates?'),
      description: t(
        'template_store_disconnect_description',
        'This workspace will no longer submit designs or read its store listings. Existing store listings and purchases are not deleted.'
      ),
      approveLabel: t('template_store_disconnect_action', 'Disconnect store'),
      cancelLabel: t('cancel', 'Cancel'),
      approveDanger: true,
    });
    if (!approved) return;
    setDisconnecting(true);
    setDisconnectError('');
    try {
      const response = await fetch('/template-store/pairing/disconnect', { method: 'POST' });
      if (response.ok) await mutate();
      else setDisconnectError(t('template_store_disconnect_failed', 'The store could not be disconnected. Check the connection and try again.'));
    } catch {
      setDisconnectError(t('template_store_disconnect_failed', 'The store could not be disconnected. Check the connection and try again.'));
    } finally {
      setDisconnecting(false);
    }
  };

  if (isLoading) return <div className="p-[40px]"><LoadingComponent /></div>;
  if (error || !data) {
    return (
      <div className="max-w-[760px]">
        <PageHeader title={t('template_store', 'Template Store')} />
        <div role="alert" className="rounded-[12px] border border-newTableBorder bg-newBgColorInner p-[24px]">
          <div className="text-[16px] font-[600] text-textColor">{t('template_store_status_error_title', 'Could not load the store connection')}</div>
          <p className="mt-[6px] text-[13px] text-newTableText">{t('template_store_status_error_description', 'Check your connection and try again.')}</p>
          <Button className="mt-[18px]" secondary onClick={() => mutate()}>{t('try_again', 'Try again')}</Button>
        </div>
      </div>
    );
  }

  const configurationError = !data.configuration.trustedRedirect || data.configuration.reachabilityRequired || pairing.error === 'configuration_required' || pairing.error === 'install_unreachable';
  const wrongOrganization = pairing.result?.reason === 'organization_mismatch';
  const denied = pairing.result?.reason === 'access_denied' || pairing.error === 'cancelled';
  const repair = data.pairing?.needsRepair;

  return (
    <div className="max-w-[900px] flex flex-col gap-[22px]">
      <PageHeader
        title={t('template_store', 'Template Store')}
        description={t('template_store_settings_description', 'Connect this workspace to sell Designer templates and follow their review status.')}
      />

      {(wrongOrganization || denied) && (
        <section className="rounded-[12px] border border-priorityMedium/40 bg-priorityMedium/5 p-[18px]" aria-live="polite">
          <h2 className="text-[15px] font-[600] text-textColor">
            {wrongOrganization
              ? t('template_store_wrong_org_title', 'The store is signed in for another workspace')
              : t('template_store_denied_title', 'Connection not approved')}
          </h2>
          <p className="mt-[6px] max-w-[65ch] text-[13px] leading-[1.6] text-newTableText">
            {wrongOrganization
              ? t('template_store_wrong_org_description', 'Sign out of the store, then retry Connect from {{workspace}}. The next Postmill ID sign-in must come from this workspace.', { workspace: data.organization.name })
              : t('template_store_denied_description', 'Nothing was connected. You can try again, or sign out of the store first if you used another workspace.')}
          </p>
          <div className="mt-[14px] flex flex-wrap gap-[10px]">
            <a href={`${data.storeOrigin}/auth/logout`} target="_blank" rel="noreferrer" className="inline-flex h-[40px] items-center rounded-[8px] border border-newTableBorder bg-btnSimple px-[16px] text-[13px] text-btnText hover:bg-boxHover">
              {t('template_store_open_signout', 'Open store sign-out')}
            </a>
            <Button onClick={() => { pairing.clearResult(); void connect(); }}>{t('template_store_retry_connect', 'Retry Connect')}</Button>
          </div>
        </section>
      )}

      <section className="overflow-hidden rounded-[12px] border border-newTableBorder bg-newBgColorInner">
        <div className="flex flex-col mobile:flex-row items-start gap-[18px] p-[24px] border-b border-newTableBorder">
          <div className="w-[52px] h-[52px] rounded-[12px] bg-btnPrimary/10 text-btnPrimaryAccent flex items-center justify-center shrink-0"><StoreMark /></div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-[10px]">
              <h2 className="text-[19px] font-[650] tracking-[-0.01em] text-textColor">Postmill Templates</h2>
              <span className={`rounded-full px-[9px] py-[3px] text-[11px] font-[600] ${data.pairing && !repair ? 'bg-(--positive)/10 text-(--positive)' : 'bg-newTableBorder/50 text-newTableText'}`}>
                {data.pairing && !repair ? t('template_store_connected_status', 'Connected') : repair ? t('template_store_reconnect_required', 'Reconnect required') : t('template_store_not_connected', 'Not connected')}
              </span>
            </div>
            <p className="mt-[7px] max-w-[65ch] text-[13px] leading-[1.6] text-newTableText">
              {data.pairing
                ? t('template_store_connected_as', 'Selling as {{account}} for this organization. The pairing remains available to teammates who can create media.', { account: data.pairing.accountName })
                : t('template_store_connect_description', 'Use the organization’s store account to submit designs for operator review. Connecting does not approve a listing automatically.')}
            </p>
          </div>
        </div>

        <div className="p-[24px] grid mobile:grid-cols-1 grid-cols-2 gap-[24px]">
          <div>
            <h3 className="text-[13px] font-[600] text-textColor">{t('template_store_permissions_title', 'Permissions requested')}</h3>
            <div className="mt-[12px] flex flex-col gap-[9px]">
              <Scope label={t('template_store_scope_profile', 'Identify the connected store account')} />
              <Scope label={t('template_store_scope_publish', 'Submit and manage this organization’s template listings')} />
            </div>
            <p className="mt-[12px] text-[12px] leading-[1.6] text-newTableText">{t('template_store_no_money_scope', 'No buying, wallet, or spending permission is requested.')}</p>
          </div>
          <div>
            <h3 className="text-[13px] font-[600] text-textColor">{t('template_store_workspace_title', 'Workspace')}</h3>
            <div className="mt-[10px] text-[14px] text-textColor">{data.organization.name}</div>
            <div className="mt-[4px] text-[12px] text-newTableText break-all">{new URL(data.storeOrigin).hostname}</div>
            {data.pairing && (
              <div className="mt-[14px] flex flex-wrap gap-x-[16px] gap-y-[8px] text-[13px]">
                <a className="text-btnPrimaryAccent hover:underline" href={`${data.storeOrigin}/selling`} target="_blank" rel="noreferrer">{t('template_store_selling', 'Selling dashboard')}</a>
                <a className="text-btnPrimaryAccent hover:underline" href={`${data.storeOrigin}/user/me/connections`} target="_blank" rel="noreferrer">{t('template_store_connections', 'Store connections')}</a>
              </div>
            )}
          </div>
        </div>

        {(configurationError || repair || pairing.error === 'start_failed') && (
          <div role="alert" className="mx-[24px] mb-[20px] rounded-[8px] border border-priorityMedium/40 bg-priorityMedium/5 p-[14px] text-[13px] leading-[1.6] text-newTableText">
            <strong className="font-[600] text-textColor">
              {repair ? t('template_store_repair_title', 'Reconnect this workspace') : t('template_store_configuration_title', 'Connection needs configuration')}
            </strong>
            <div className="mt-[3px]">
              {repair
                ? t('template_store_repair_description', 'The grant was revoked, expired, or could not be refreshed safely. Reconnect before selling another design.')
                : pairing.error === 'start_failed'
                  ? t('template_store_start_failed', 'The store could not start pairing. Check that it is reachable and try again.')
                  : !data.configuration.trustedRedirect
                    ? t('template_store_redirect_mismatch', 'Add {{callback}} to FEDERATION_TRUSTED_REDIRECT_URIS. This setting replaces the built-in default, so retain any other required callback.', { callback: data.configuration.expectedStoreCallback })
                    : t('template_store_reachability', 'The store must reach {{url}}. A private install cannot pair with a public store; use a public HTTPS install URL or a local store for testing.', { url: data.configuration.installDiscoveryUrl })}
            </div>
          </div>
        )}

        {disconnectError && (
          <div role="alert" className="mx-[24px] mb-[20px] rounded-[8px] bg-dangerText/10 p-[14px] text-[13px] text-dangerText">
            {disconnectError}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-[12px] border-t border-newTableBorder px-[24px] py-[18px]">
          <div className="text-[12px] text-newTableText">
            {!canManage ? t('template_store_admin_required', 'Ask an organization admin to manage this connection.') : t('template_store_review_note', 'Every submitted design is reviewed before it can go on sale.')}
          </div>
          {canManage && (
            <div className="flex gap-[10px]">
              {data.pairing && <Button secondary danger loading={disconnecting} onClick={disconnect}>{t('template_store_disconnect', 'Disconnect')}</Button>}
              {pairing.waiting ? (
                <Button secondary onClick={pairing.cancel}>{t('cancel', 'Cancel')}</Button>
              ) : (
                <Button disabled={configurationError} onClick={connect}>
                  {data.pairing ? t('template_store_reconnect', 'Reconnect store') : t('template_store_connect', 'Connect Postmill Templates')}
                </Button>
              )}
            </div>
          )}
        </div>
      </section>
    </div>
  );
};
