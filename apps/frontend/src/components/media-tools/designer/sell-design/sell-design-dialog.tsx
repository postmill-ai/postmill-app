'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { Button } from '@postmill-ai/react/form/button';
import SafeImage from '@postmill-ai/react/helpers/safe.image';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { useTemplateStoreStatus } from '@postmill-ai/frontend/components/settings/template-store/use-template-store-status';
import { useTemplateStorePairing } from '@postmill-ai/frontend/components/settings/template-store/use-template-store-pairing';
import { SellDesignForm } from './sell-design-form';

const ACTIVE = ['queued', 'rendering', 'packaging', 'ready', 'uploading', 'uncertain', 'awaiting_credits', 'submitted', 'processing'];
const TERMINAL = ['pending_review', 'live', 'rejected', 'suspended', 'delisted', 'deleted', 'failed', 'needs_reconciliation'];

interface Submission {
  id: string;
  status: string;
  storeTemplateId?: string;
  storeOrigin: string;
  name: string;
  metadata?: any;
  processingError?: string;
  errorCode?: string;
  renders?: Array<{ outputId: string; status: string; bytes: number }>;
  listing?: any;
}

const Preview = ({ src, name, outputs, mode }: { src?: string; name: string; outputs: number; mode: string }) => (
  <aside className="sell-design-preview bg-designerCanvas/45 flex flex-col justify-between gap-[18px] p-[24px] mobile:flex-row mobile:items-center mobile:gap-[14px] mobile:p-[16px] mobile:border-b mobile:border-studioBorder/50">
    <div className="mobile:w-[92px] mobile:shrink-0">
      <div className="aspect-[4/3] max-h-[310px] mobile:max-h-[76px] w-full rounded-[8px] border border-studioBorder/50 bg-designerCanvas overflow-hidden flex items-center justify-center shadow-previewShadow">
        {src ? <SafeImage src={src} alt={name} className="w-full h-full object-contain" /> : <div className="text-[13px] text-newTableText">Design preview</div>}
      </div>
    </div>
    <div className="border-t border-studioBorder/50 pt-[16px] mobile:border-t-0 mobile:pt-0 mobile:min-w-0">
      <div className="text-[17px] font-[650] leading-[1.35] text-textColor break-words">{name}</div>
      <div className="mt-[6px] text-[12px] text-newTableText">{mode === 'video' ? 'Video design' : 'Image design'} · {outputs} {outputs === 1 ? 'format' : 'formats'}</div>
    </div>
  </aside>
);

export const ResultView = ({ submission, onClose, onNew, onRetry }: { submission: Submission; onClose: () => void; onNew: () => void; onRetry: () => void }) => {
  const t = useT();
  const status = submission.status;
  const content: Record<string, { title: string; description: string; tone: string }> = {
    pending_review: { title: t('sell_pending_title', 'Your design is pending review'), description: t('sell_pending_description', 'The store has verified the package and prepared protected samples. An operator now reviews rights, fonts, linked media and listing quality before it can go on sale.'), tone: 'text-priorityMedium' },
    live: { title: t('sell_live_title', 'Your design is live'), description: t('sell_live_description', 'The listing is approved and available in Postmill Templates.'), tone: 'text-positive' },
    rejected: { title: t('sell_rejected_title', 'The listing was not approved'), description: submission.listing?.rejectionReason || submission.processingError || t('sell_rejected_description', 'Open the selling dashboard for the review details. You can edit the design and submit a new version.'), tone: 'text-dangerText' },
    failed: { title: t('sell_failed_title', 'The submission could not be completed'), description: submission.processingError || t('sell_failed_description', 'Review the file issue and start a new attempt.'), tone: 'text-dangerText' },
    suspended: { title: t('sell_suspended_title', 'Paused by the store'), description: submission.listing?.rejectionReason || t('sell_suspended_description', 'The store has paused this listing. Existing purchases are unaffected.'), tone: 'text-priorityMedium' },
    delisted: { title: t('sell_delisted_title', 'Removed from sale'), description: t('sell_delisted_description', 'This listing is no longer available for new purchases. Existing buyers keep their files.'), tone: 'text-priorityMedium' },
    deleted: { title: t('sell_deleted_title', 'Deleted from the storefront'), description: t('sell_deleted_description', 'The store removed this listing from the storefront.'), tone: 'text-dangerText' },
    needs_reconciliation: { title: t('sell_reconcile_title', 'Check the selling dashboard'), description: t('sell_reconcile_description', 'The upload outcome stayed unknown beyond the safe retry window. Check whether the store accepted it before creating another submission.'), tone: 'text-priorityMedium' },
  };
  const selected = content[status] || {
    title: t('sell_unknown_title', 'This listing has a new store status'),
    description: t('sell_unknown_description', 'This Postmill version does not recognize “{{status}}”. Open the selling dashboard for the current state.', { status }),
    tone: 'text-newTableText',
  };
  const selling = `${submission.storeOrigin}/selling`;
  const liveUrl = submission.storeTemplateId ? `${submission.storeOrigin}/templates/${submission.storeTemplateId}` : selling;
  return (
    <div className="flex flex-col items-start justify-center min-h-[390px] max-w-[540px]">
      <div className={`text-[12px] font-[650] ${selected.tone}`}>{status.replace(/_/g, ' ')}</div>
      <h2 className="mt-[10px] text-[26px] leading-[1.2] font-[700] tracking-[-0.025em] text-textColor">{selected.title}</h2>
      <p className="mt-[12px] text-[14px] leading-[1.7] text-newTableText">{selected.description}</p>
      <div className="mt-[24px] flex flex-wrap gap-[10px]">
        {status === 'live' && <a href={liveUrl} target="_blank" rel="noreferrer" className="inline-flex h-[40px] items-center rounded-[8px] bg-btnPrimary px-[18px] text-[13px] text-white">{t('sell_view_live', 'View live listing')}</a>}
        <a href={selling} target="_blank" rel="noreferrer" className="inline-flex h-[40px] items-center rounded-[8px] border border-newTableBorder bg-btnSimple px-[18px] text-[13px] text-btnText">{t('sell_view_selling', 'View selling dashboard')}</a>
        {['rejected', 'failed'].includes(status) && <Button onClick={onNew}>{t('sell_new_attempt', 'Start a new submission')}</Button>}
        {status === 'needs_reconciliation' && <Button onClick={onRetry}>{t('sell_refresh_status', 'Refresh status')}</Button>}
        <Button secondary onClick={onClose}>{t('sell_back_design', 'Back to design')}</Button>
      </div>
    </div>
  );
};

export const SellDesignDialog = ({ store, initialPreview, saveDesign, onClose }: {
  store: any;
  initialPreview?: string;
  saveDesign: () => Promise<boolean>;
  onClose: () => void;
}) => {
  const t = useT();
  const fetch = useFetch();
  const permissions = usePermissions();
  const statusQuery = useTemplateStoreStatus();
  const { mutate: mutateStatus } = statusQuery;
  const pairing = useTemplateStorePairing();
  const designId = store((state: any) => state.designId);
  const designName = store((state: any) => state.designName);
  const isDirty = store((state: any) => state.isDirty);
  const doc = store((state: any) => state.doc);
  const [options, setOptions] = useState<any>(null);
  const [latest, setLatest] = useState<Submission | null>(null);
  const [submission, setSubmission] = useState<Submission | null>(null);
  const [screen, setScreen] = useState<'loading' | 'connect' | 'save' | 'form' | 'progress' | 'result' | 'error'>('loading');
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState('');
  const skipLatest = useRef(false);
  const storeOrigin = statusQuery.data?.storeOrigin || submission?.storeOrigin || 'https://templates.postmill.ai';
  const canManage = !permissions.isResolved || permissions.hasPermission('organization', 'update');

  const load = useCallback(async () => {
    if (!statusQuery.data?.pairing || statusQuery.data.pairing.needsRepair) return;
    setLoadError('');
    try {
      const [optionsResponse, latestResponse] = await Promise.all([
        fetch('/template-store/options'),
        designId && !skipLatest.current ? fetch(`/template-store/designs/${designId}/latest`) : Promise.resolve(null),
      ]);
      if (!optionsResponse.ok) throw new Error('options');
      const nextOptions = await optionsResponse.json();
      setOptions(nextOptions);
      const nextLatest = latestResponse?.ok ? await latestResponse.json().catch((): null => null) : null;
      setLatest(nextLatest);
      if (nextLatest) {
        setSubmission(nextLatest);
        setScreen(TERMINAL.includes(nextLatest.status) ? 'result' : 'progress');
      } else {
        setScreen('form');
      }
    } catch {
      setLoadError(t('sell_load_error', 'The store listing options could not be loaded. Check the connection and try again.'));
      setScreen('error');
    }
  }, [designId, fetch, statusQuery.data, t]);

  useEffect(() => {
    if (statusQuery.isLoading) return;
    if (statusQuery.error || !statusQuery.data) return setScreen('error');
    if (!statusQuery.data.pairing || statusQuery.data.pairing.needsRepair) return setScreen('connect');
    if (!designId || isDirty) return setScreen('save');
    void load();
  }, [statusQuery.data, statusQuery.error, statusQuery.isLoading, designId, isDirty, load]);

  useEffect(() => {
    if (pairing.result?.paired) {
      void mutateStatus().then(() => load());
    }
  }, [pairing.result, mutateStatus, load]);

  useEffect(() => {
    if (screen !== 'progress' || !submission?.id || TERMINAL.includes(submission.status)) return;
    let stopped = false;
    const tick = async () => {
      const response = await fetch(`/template-store/submissions/${submission.id}`);
      if (!response.ok || stopped) return;
      const next = await response.json();
      setSubmission(next);
      if (TERMINAL.includes(next.status)) setScreen('result');
    };
    const timer = window.setInterval(tick, 2000);
    void tick();
    return () => { stopped = true; window.clearInterval(timer); };
  }, [fetch, screen, submission?.id, submission?.status]);

  const save = async () => {
    setSaving(true);
    try {
      if (await saveDesign()) await load();
    } finally {
      setSaving(false);
    }
  };
  const retry = async () => {
    if (!submission) return;
    const response = await fetch(`/template-store/submissions/${submission.id}/retry`, { method: 'POST' });
    if (response.ok) {
      const next = await response.json();
      setSubmission(next);
      setScreen('progress');
    }
  };
  const resetNew = () => {
    skipLatest.current = true;
    setLatest(null);
    setSubmission(null);
    setScreen('form');
  };
  const preview = <Preview src={initialPreview} name={designName} outputs={doc.outputs.length} mode={doc.mode} />;
  const statusData = statusQuery.data;
  const configurationError = statusData && (!statusData.configuration.trustedRedirect || statusData.configuration.reachabilityRequired);

  return (
    <div className="sell-design-dialog mx-auto grid grid-cols-[38%_62%] mobile:grid-cols-1 mobile:grid-rows-[auto_minmax(0,1fr)] w-[min(1100px,calc(100vw-32px))] h-[min(760px,calc(100dvh-48px))] mobile:h-[calc(100dvh-48px)] overflow-hidden rounded-[12px] border border-newTableBorder bg-newBgColorInner">
      {preview}
      <main className="min-w-0 min-h-0 flex flex-col">
        <header className="flex items-center justify-between gap-[12px] px-[28px] py-[20px] border-b border-newTableBorder shrink-0">
          <div>
            <div className="text-[22px] font-[700] tracking-[-0.02em] text-textColor">{t('sell_design', 'Sell Design')}</div>
            <div className="mt-[3px] text-[12px] text-newTableText">Postmill Templates</div>
          </div>
          <Button secondary className="px-[14px] h-[34px] text-[12px]" onClick={onClose}>{t('close', 'Close')}</Button>
        </header>
        <div className="flex-1 min-h-0 overflow-y-auto mobile:overflow-hidden p-[28px] mobile:p-[20px]">
          {(screen === 'loading' || statusQuery.isLoading) && (
            <div className="min-h-[350px] flex flex-col justify-center">
              <div className="w-[70%] h-[24px] rounded-[6px] bg-newTableBorder/50 animate-pulse" />
              <div className="mt-[16px] w-[92%] h-[12px] rounded-[4px] bg-newTableBorder/40 animate-pulse" />
              <p className="mt-[24px] text-[13px] text-newTableText">{t('sell_checking', 'Checking your design and store connection…')}</p>
            </div>
          )}
          {screen === 'error' && (
            <div className="min-h-[350px] flex flex-col justify-center" role="alert">
              <h2 className="text-[22px] font-[650] text-textColor">{t('sell_unavailable', 'Selling is unavailable right now')}</h2>
              <p className="mt-[10px] text-[13px] leading-[1.7] text-newTableText">{loadError || t('sell_status_error', 'The store connection could not be read. Try again from the Export menu.')}</p>
              <Button className="mt-[20px] self-start" onClick={() => load()}>{t('try_again', 'Try again')}</Button>
            </div>
          )}
          {screen === 'connect' && statusData && (
            <div className="min-h-[390px] flex flex-col justify-center max-w-[540px]">
              <div className="text-[12px] font-[650] text-btnPrimaryAccent">{t('sell_connect_step', 'One-time store connection')}</div>
              <h2 className="mt-[10px] text-[25px] font-[700] tracking-[-0.02em] text-textColor">{t('sell_connect_title', 'Connect this workspace to sell')}</h2>
              <p className="mt-[12px] text-[14px] leading-[1.7] text-newTableText">{t('sell_connect_description', 'Postmill Templates uses your organization’s store account. Pairing requests account identification and template publishing only—never buying or wallet spending.')}</p>
              {pairing.result?.reason === 'organization_mismatch' && (
                <div className="mt-[16px] rounded-[8px] border border-priorityMedium/40 bg-priorityMedium/5 p-[14px] text-[13px] leading-[1.6] text-newTableText">
                  {t('sell_wrong_org', 'The store is signed in for another workspace. Sign out of the store, then retry Connect from this workspace.')}
                  <a className="block mt-[8px] text-btnPrimaryAccent hover:underline" href={`${storeOrigin}/auth/logout`} target="_blank" rel="noreferrer">{t('template_store_open_signout', 'Open store sign-out')}</a>
                </div>
              )}
              {configurationError && (
                <div className="mt-[16px] rounded-[8px] border border-priorityMedium/40 p-[14px] text-[13px] leading-[1.6] text-newTableText">
                  {!statusData.configuration.trustedRedirect
                    ? t('template_store_redirect_mismatch', 'Add {{callback}} to FEDERATION_TRUSTED_REDIRECT_URIS. This setting replaces the built-in default, so retain any other required callback.', { callback: statusData.configuration.expectedStoreCallback })
                    : t('template_store_reachability', 'The store must reach {{url}}. A private install cannot pair with a public store; use a public HTTPS install URL or a local store for testing.', { url: statusData.configuration.installDiscoveryUrl })}
                </div>
              )}
              <div className="mt-[22px] flex items-center gap-[12px]">
                {canManage ? pairing.waiting ? <Button secondary onClick={pairing.cancel}>{t('cancel', 'Cancel')}</Button> : <Button disabled={!!configurationError} onClick={() => pairing.start(window.location.pathname + window.location.search)}>{t('template_store_connect', 'Connect Postmill Templates')}</Button> : <p className="text-[13px] text-newTableText">{t('sell_admin_connect', 'Ask an organization admin to connect the store. You can submit through an existing pairing once it is connected.')}</p>}
              </div>
            </div>
          )}
          {screen === 'save' && (
            <div className="min-h-[390px] flex flex-col justify-center max-w-[520px]">
              <h2 className="text-[24px] font-[700] tracking-[-0.02em] text-textColor">{t('sell_save_title', 'Save this version before selling')}</h2>
              <p className="mt-[12px] text-[14px] leading-[1.7] text-newTableText">{t('sell_save_description', 'The store receives the exact saved design you review here. Later canvas edits will not change the submission.')}</p>
              <Button className="mt-[22px] self-start" loading={saving} onClick={save}>{t('sell_save_continue', 'Save and continue')}</Button>
            </div>
          )}
          {screen === 'form' && options && (
            <SellDesignForm
              store={store}
              options={options}
              storeOrigin={storeOrigin}
              onCancel={onClose}
              onSubmitted={(next) => { setSubmission(next); setScreen('progress'); }}
            />
          )}
          {screen === 'progress' && submission && (
            <div className="min-h-[390px] flex flex-col justify-center max-w-[540px]">
              <div className="text-[12px] font-[650] text-btnPrimaryAccent">{t('sell_progress_step', 'Submission in progress')}</div>
              <h2 className="mt-[10px] text-[25px] font-[700] tracking-[-0.02em] text-textColor">
                {submission.errorCode === 'pairing_repair_required' ? t('sell_repair_title', 'Reconnect the store to continue') : submission.status === 'awaiting_credits' ? t('sell_credits_title', 'Video-export allowance is needed') : submission.status === 'uncertain' ? t('sell_uncertain_title', 'The upload outcome is uncertain') : t('sell_preparing_title', 'Preparing your design for review')}
              </h2>
              <p className="mt-[12px] text-[14px] leading-[1.7] text-newTableText">{submission.processingError || t('sell_progress_description', 'You can close this window. The saved submission continues on the server and resumes here when you reopen Sell Design.')}</p>
              <div className="mt-[22px] flex flex-col gap-[10px]">
                {(submission.renders || []).map((render) => (
                  <div key={render.outputId} className="flex items-center justify-between gap-[12px] border-b border-newTableBorder pb-[8px] text-[12px]"><span className="text-textColor">{render.outputId}</span><span className="text-newTableText">{render.status}</span></div>
                ))}
                {!['awaiting_credits', 'uncertain'].includes(submission.status) && submission.errorCode !== 'pairing_repair_required' && <div className="h-[4px] rounded-full bg-newTableBorder/50 overflow-hidden"><div className="h-full w-1/3 bg-btnPrimary animate-pulse" /></div>}
              </div>
              <div className="mt-[22px] flex gap-[10px]">
                {(['awaiting_credits', 'uncertain'].includes(submission.status) || submission.errorCode === 'pairing_repair_required') && <Button onClick={retry}>{t('sell_resume', 'Resume submission')}</Button>}
                <Button secondary onClick={onClose}>{t('sell_close_continue', 'Close and continue in background')}</Button>
              </div>
            </div>
          )}
          {screen === 'result' && submission && <ResultView submission={submission} onClose={onClose} onNew={resetNew} onRetry={load} />}
        </div>
      </main>
    </div>
  );
};
