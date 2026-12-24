'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS } from '@postmill-ai/helpers/utils/template.store.submission.retention';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { Button } from '@postmill-ai/react/form/button';
import SafeImage from '@postmill-ai/react/helpers/safe.image';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { useDecisionModal } from '@postmill-ai/frontend/components/layout/new-modal';
import { useTemplateStoreStatus } from '@postmill-ai/frontend/components/settings/template-store/use-template-store-status';
import { useTemplateStorePairing } from '@postmill-ai/frontend/components/settings/template-store/use-template-store-pairing';
import { SellDesignForm } from './sell-design-form';
import {
  isActionableSubmission,
  isDestinationMismatch,
  isDestinationUnbound,
  isInProgressStatus,
  SellDesignSubmission,
  useSellDesignLatest,
  useSellDesignOptions,
  useSellDesignPreflight,
  useSellDesignSubmission,
} from './use-sell-design';

const NEW_ATTEMPT_STATUSES = new Set([
  'cancelled',
  'rejected',
  'failed',
  'suspended',
  'delisted',
  'deleted',
  'needs_reconciliation',
]);

const LEGACY_CANCELLABLE_STATUSES = new Set([
  'queued',
  'rendering',
  'packaging',
  'ready',
  'uploading',
  'uncertain',
  'awaiting_credits',
]);

const LEGACY_DUPLICATE_RISK_STATUSES = new Set([
  'live',
  'pending_review',
  'submitted',
  'processing',
  'moderated',
  'uncertain',
  'uploading',
]);

const statusLabel = (status: string, t: ReturnType<typeof useT>) => ({
  queued: t('sell_status_queued', 'Waiting to start'),
  rendering: t('sell_status_rendering', 'Rendering formats'),
  packaging: t('sell_status_packaging', 'Building the design package'),
  ready: t('sell_status_ready', 'Ready to upload'),
  uploading: t('sell_status_uploading', 'Uploading to the store'),
  submitted: t('sell_status_submitted', 'Submitted to the store'),
  processing: t('sell_status_processing', 'Store processing'),
  pending_review: t('sell_status_pending_review', 'Pending review'),
  live: t('sell_status_live', 'Live'),
  rejected: t('sell_status_rejected', 'Not approved'),
  failed: t('sell_status_failed', 'Failed'),
  suspended: t('sell_status_suspended', 'Suspended'),
  delisted: t('sell_status_delisted', 'Delisted'),
  deleted: t('sell_status_deleted', 'Deleted'),
  cancelled: t('sell_status_cancelled', 'Cancelled'),
  moderated: t('sell_status_moderated', 'Moderated'),
  needs_reconciliation: t('sell_status_reconciliation', 'Needs reconciliation'),
  awaiting_credits: t('sell_status_awaiting_credits', 'Waiting for allowance'),
  uncertain: t('sell_status_uncertain', 'Upload outcome uncertain'),
} as Record<string, string>)[status] || t('sell_status_unknown', 'Unknown status');

const renderStatusLabel = (status: string, t: ReturnType<typeof useT>) => ({
  pending: t('sell_render_pending', 'Queued'),
  rendering: t('sell_render_rendering', 'Rendering'),
  completed: t('sell_render_completed', 'Rendered'),
  deleted: t('sell_render_deleted', 'Removed'),
  failed: t('sell_render_failed', 'Failed'),
} as Record<string, string>)[status] || statusLabel(status, t);

const specificFailureCopy = (errorCode: string | undefined, t: ReturnType<typeof useT>) => ({
  render_enqueue_failed: t('sell_error_render_enqueue', 'A video render could not be queued. Check video-export availability, then start a new submission.'),
  render_missing: t('sell_error_render_missing', 'A temporary video render is no longer available. Start a new submission to render that format again.'),
  render_failed: t('sell_error_render_failed', 'A video render failed. Start a new submission to render the design again.'),
  submission_too_large: t('sell_error_submission_too_large', 'The package exceeds the store size limits. Reduce embedded media or video sizes before starting a new submission.'),
  packaging_failed: t('sell_error_packaging', 'Postmill could not build the editable design package. Start a new submission; if this repeats, check the design’s linked assets and fonts.'),
  artifact_invalid: t('sell_error_artifact_invalid', 'The store rejected the design package as invalid. Review the design’s assets and fonts before starting a new submission.'),
  submission_expired: t('sell_error_submission_expired', 'The submission expired before the store confirmed an outcome. Reconcile it in the selling dashboard before creating another one.'),
  upload_outcome_unknown: t('sell_error_upload_unknown', 'The store never confirmed the upload outcome. Check the selling dashboard for a duplicate before starting another submission.'),
  handler_unavailable: t('sell_error_handler_unavailable', 'The submission did not start processing. Choose Resume submission to try again; if it keeps failing, ask an administrator to check the background job system.'),
  destination_mismatch: t('sell_error_destination_mismatch', 'This submission belongs to a different Postmill Templates store or seller account. Reconnect that account in Settings and retry, or cancel and start a new submission.'),
  store_validation_unknown: t(
    'sell_error_store_validation_unknown',
    'The store and this install could not agree on the submission format. Your files are preserved for {{days}} days ({{videoDays}} days for video submissions). Update the store or install, then resume this submission, or cancel it to release the files.',
    {
      days: TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS.image,
      videoDays: TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS.video,
    },
  ),
  store_validation_expired: t(
    'sell_error_store_validation_expired',
    'This submission was kept for {{days}} days ({{videoDays}} days for video submissions) waiting for the store or install to be updated. Its files have now been released. Start a new submission once they are compatible.',
    {
      days: TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS.image,
      videoDays: TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS.video,
    },
  ),
} as Record<string, string>)[errorCode || ''];

const legacyDuplicateRisk = (submission?: SellDesignSubmission | null) =>
  isDestinationUnbound(submission)
  && (
    submission?.destinationUnboundDuplicateRisk === true
    || !!submission?.storeTemplateId
    || LEGACY_DUPLICATE_RISK_STATUSES.has(submission?.status || '')
    || (submission?.status === 'cancelled' && submission.errorCode === 'upload_outcome_unknown')
  );

const submissionFailureCopy = (submission: SellDesignSubmission, t: ReturnType<typeof useT>) =>
  isDestinationUnbound(submission)
  && ['destination_mismatch', 'handler_unavailable'].includes(submission.errorCode || '')
    ? t('sell_error_destination_unbound', 'This submission was created before Postmill recorded its store account, so it cannot be resumed or refreshed. Start a new submission to publish this design again.')
    : specificFailureCopy(submission.errorCode, t);

const failureCopy = (submission: SellDesignSubmission, t: ReturnType<typeof useT>) =>
  submissionFailureCopy(submission, t) || submission.processingError || t('sell_failed_description', 'Review the file issue and start a new attempt.');

const jobReadinessCopy = (jobError: string | undefined, t: ReturnType<typeof useT>) => ({
  'Selling requires Inngest': t('sell_job_error_inngest_required', 'Selling needs the background job system (Inngest), which is disabled on this install. Ask an administrator to enable it, then retry.'),
  'Inngest is not ready': t('sell_job_error_inngest_not_ready', 'The background job system (Inngest) is not ready yet. Wait a moment and retry.'),
  'Inngest health is unavailable': t('sell_job_error_inngest_health', 'The background job system (Inngest) health could not be checked. Retry, and ask an administrator to review it if this repeats.'),
} as Record<string, string>)[jobError || ''] || t('sell_job_error_unknown', 'The submission readiness check reported a problem. Retry, and ask an administrator to review the background job system if this repeats.');

const Preview = ({ src, name, outputs, mode }: { src?: string; name: string; outputs: number; mode: string }) => {
  const t = useT();
  return (
  <aside className="sell-design-preview bg-designerCanvas/45 flex flex-col justify-between gap-[18px] p-[24px] mobile:flex-row mobile:items-center mobile:gap-[14px] mobile:p-[16px] mobile:border-b mobile:border-studioBorder/50">
    <div className="mobile:w-[92px] mobile:shrink-0">
      <div className="aspect-[4/3] max-h-[310px] mobile:max-h-[76px] w-full rounded-[8px] border border-studioBorder/50 bg-designerCanvas overflow-hidden flex items-center justify-center shadow-previewShadow">
        {src ? <SafeImage src={src} alt={name} className="w-full h-full object-contain" /> : <div className="text-[13px] text-newTableText">{t('sell_design_preview', 'Design preview')}</div>}
      </div>
    </div>
    <div className="border-t border-studioBorder/50 pt-[16px] mobile:border-t-0 mobile:pt-0 mobile:min-w-0">
      <div className="text-[17px] font-[650] leading-[1.35] text-textColor break-words">{name}</div>
      <div className="mt-[6px] text-[12px] text-newTableText">{mode === 'video' ? t('sell_mode_video', 'Video design') : t('sell_mode_image', 'Image design')} · {outputs} {t('sell_format', outputs === 1 ? 'format' : 'formats', { count: outputs })}</div>
    </div>
  </aside>
  );
};

export const ResultView = ({
  submission,
  onClose,
  onNew,
  onRetry,
  onResume,
  onCancel,
  retrying = false,
  resuming = false,
  cancelling = false,
  actionError = '',
}: {
  submission: SellDesignSubmission;
  onClose: () => void;
  onNew: () => void;
  onRetry: () => void;
  onResume?: () => void;
  onCancel?: () => void;
  retrying?: boolean;
  resuming?: boolean;
  cancelling?: boolean;
  actionError?: string;
}) => {
  const t = useT();
  const status = submission.status;
  const unbound = isDestinationUnbound(submission);
  const storeValidationUnknown = status === 'needs_reconciliation' && submission.errorCode === 'store_validation_unknown';
  const canStartNew = !storeValidationUnknown && (NEW_ATTEMPT_STATUSES.has(status) || unbound);
  const content: Record<string, { title: string; description: string; tone: string }> = {
    pending_review: { title: t('sell_pending_title', 'Your design is pending review'), description: t('sell_pending_description', 'The store has verified the package and prepared protected samples. An operator now reviews rights, fonts, linked media and listing quality before it can go on sale.'), tone: 'text-priorityMedium' },
    live: { title: t('sell_live_title', 'Your design is live'), description: t('sell_live_description', 'The listing is approved and available in Postmill Templates.'), tone: 'text-(--positive)' },
    rejected: { title: t('sell_rejected_title', 'The listing was not approved'), description: submission.listing?.rejectionReason || submission.processingError || t('sell_rejected_description', 'Open the selling dashboard for the review details. You can edit the design and submit a new version.'), tone: 'text-dangerText' },
    failed: { title: t('sell_failed_title', 'The submission could not be completed'), description: failureCopy(submission, t), tone: 'text-dangerText' },
    cancelled: {
      title: t('sell_cancelled_title', 'The submission was cancelled'),
      description: legacyDuplicateRisk(submission)
        ? t('sell_legacy_cancelled_description', 'Cancellation stopped local processing, but this pre-upgrade submission may already have been accepted by the store. Check the selling dashboard for an existing listing before starting another submission.')
        : t('sell_cancelled_description', 'No listing was created from this attempt. Temporary submission files are being removed. You can start a new submission whenever you are ready.'),
      tone: 'text-newTableText',
    },
    moderated: { title: t('sell_moderated_title', 'The store moderated this listing'), description: submission.listing?.rejectionReason || submission.processingError || t('sell_moderated_description', 'The store changed this listing during moderation. Open the selling dashboard for the decision and any available next steps.'), tone: 'text-priorityMedium' },
    suspended: { title: t('sell_suspended_title', 'Paused by the store'), description: submission.listing?.rejectionReason || t('sell_suspended_description', 'The store has paused this listing. Existing purchases are unaffected.'), tone: 'text-priorityMedium' },
    delisted: { title: t('sell_delisted_title', 'Removed from sale'), description: t('sell_delisted_description', 'This listing is no longer available for new purchases. Existing buyers keep their files.'), tone: 'text-priorityMedium' },
    deleted: { title: t('sell_deleted_title', 'Deleted from the storefront'), description: t('sell_deleted_description', 'The store removed this listing from the storefront.'), tone: 'text-dangerText' },
    needs_reconciliation: { title: storeValidationUnknown ? t('sell_store_validation_title', 'Store and install versions are incompatible') : t('sell_reconcile_title', 'Check the selling dashboard'), description: submissionFailureCopy(submission, t) || submission.processingError || t('sell_reconcile_description', 'The upload outcome stayed unknown beyond the safe retry window. Check whether the store accepted it before creating another submission.'), tone: 'text-priorityMedium' },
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
      <div className={`text-[12px] font-[650] ${selected.tone}`}>{statusLabel(status, t)}</div>
      <h2 className="mt-[10px] text-[26px] leading-[1.2] font-[700] tracking-[-0.025em] text-textColor">{selected.title}</h2>
      <p className="mt-[12px] text-[14px] leading-[1.7] text-newTableText">{selected.description}</p>
      {unbound ? (
        <div role="alert" className="mt-[16px] w-full rounded-[6px] border border-priorityMedium/40 bg-priorityMedium/5 px-[12px] py-[9px] text-[12px] leading-[1.6] text-newTableText">
          {t('sell_legacy_destination_notice', 'This submission was created before Postmill recorded its store account. Its original account was never saved, so Postmill cannot resume it or refresh its status. Start a new submission to publish this design again.')}
        </div>
      ) : submission.destinationMismatch && (
        <div role="alert" className="mt-[16px] w-full rounded-[6px] border border-priorityMedium/40 bg-priorityMedium/5 px-[12px] py-[9px] text-[12px] leading-[1.6] text-newTableText">
          {t('sell_destination_mismatch_notice', 'This listing belongs to a different store account. Reconnect that account in Settings to refresh its status.')}
        </div>
      )}
      {actionError && <div role="alert" className="mt-[16px] w-full rounded-[6px] bg-dangerText/10 px-[12px] py-[9px] text-[12px] text-dangerText">{actionError}</div>}
      <div className="mt-[24px] flex flex-wrap gap-[10px]">
        {status === 'live' && <a href={liveUrl} target="_blank" rel="noreferrer" className="inline-flex h-[40px] items-center rounded-[8px] bg-btnPrimary px-[18px] text-[13px] text-white">{t('sell_view_live', 'View live listing')}</a>}
        <a href={selling} target="_blank" rel="noreferrer" className="inline-flex h-[40px] items-center rounded-[8px] border border-newTableBorder bg-btnSimple px-[18px] text-[13px] text-btnText">{t('sell_view_selling', 'View selling dashboard')}</a>
        {status === 'failed' && submission.errorCode === 'handler_unavailable' && onResume && !unbound && <Button loading={resuming} onClick={onResume}>{t('sell_resume', 'Resume submission')}</Button>}
        {storeValidationUnknown && onResume && !unbound && <Button loading={resuming} onClick={onResume}>{t('sell_resume', 'Resume submission')}</Button>}
        {storeValidationUnknown && onCancel && !unbound && <Button secondary loading={cancelling} onClick={onCancel}>{t('sell_cancel_submission', 'Cancel submission')}</Button>}
        {canStartNew && <Button onClick={onNew}>{status === 'needs_reconciliation' ? t('sell_new_attempt_anyway', 'Start a new submission anyway') : ['suspended', 'delisted', 'deleted'].includes(status) ? t('sell_new_version', 'Submit a new version') : t('sell_new_attempt', 'Start a new submission')}</Button>}
        {status === 'needs_reconciliation' && !storeValidationUnknown && !unbound && <Button secondary loading={retrying} onClick={onRetry}>{t('sell_refresh_status', 'Refresh status')}</Button>}
        <Button secondary onClick={onClose}>{t('sell_back_design', 'Back to design')}</Button>
      </div>
    </div>
  );
};

export const SellDesignDialog = ({ store, initialPreview, saveDesign, onClose, onDirtyChange }: {
  store: any;
  initialPreview?: string;
  saveDesign: () => Promise<boolean>;
  onClose: () => void;
  onDirtyChange?: (dirty: boolean) => void;
}) => {
  const t = useT();
  const fetch = useFetch();
  const permissions = usePermissions();
  const decision = useDecisionModal();
  const statusQuery = useTemplateStoreStatus();
  const pairing = useTemplateStorePairing();
  const designId = store((state: any) => state.designId);
  const designName = store((state: any) => state.designName);
  const isDirty = store((state: any) => state.isDirty);
  const doc = store((state: any) => state.doc);
  const [selectedSubmission, setSelectedSubmission] = useState<SellDesignSubmission | null>(null);
  const [startedNew, setStartedNew] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [actionError, setActionError] = useState('');
  const [actionPending, setActionPending] = useState<'load' | 'resume' | 'status' | 'cancel' | null>(null);
  const statusData = statusQuery.data;
  const mutateStatus = statusQuery.mutate;
  const connected = !!statusData?.pairing && !statusData.pairing.needsRepair;
  const resourceEnabled = connected && !!designId;
  const optionsQuery = useSellDesignOptions(resourceEnabled);
  const latestQuery = useSellDesignLatest(designId, resourceEnabled && !startedNew);
  const preflightQuery = useSellDesignPreflight(designId, resourceEnabled);
  const baseSubmission = selectedSubmission || (!startedNew ? latestQuery.data || null : null);
  const polledSubmission = useSellDesignSubmission(baseSubmission, isActionableSubmission(baseSubmission));
  const submission = polledSubmission.data || baseSubmission;
  const replaceSubmission = polledSubmission.replace;
  const storeOrigin = statusData?.storeOrigin || submission?.storeOrigin || 'https://templates.postmill.ai';
  const canManage = !permissions.isResolved || permissions.hasPermission('organization', 'update');
  const unboundSubmission = isDestinationUnbound(submission);
  const waitingStatus = !!submission && (
    isInProgressStatus(submission.status)
    || ['awaiting_credits', 'uncertain'].includes(submission.status)
  );
  const waitingForUser = !!submission && (
    ['awaiting_credits', 'uncertain'].includes(submission.status)
    || (waitingStatus && (
      submission.errorCode === 'pairing_repair_required'
      || submission.errorCode === 'destination_mismatch'
      || submission.destinationMismatch === true
      || unboundSubmission
    ))
  );

  useEffect(() => {
    if (pairing.result?.paired) void mutateStatus();
  }, [pairing.result?.paired, mutateStatus]);

  const latestSubmission = !startedNew ? latestQuery.data : null;
  useEffect(() => {
    // The latest read is the server's current state; a status cached by an earlier
    // open of this dialog must not win over it.
    if (latestSubmission) void replaceSubmission(latestSubmission);
  }, [latestSubmission, replaceSubmission]);

  const mutatePreflight = preflightQuery.mutate;
  const wasDirty = useRef(isDirty);
  useEffect(() => {
    // The readiness facts describe the saved design, so read them again once a
    // dirty design has been saved (Save and continue, autosave or a collaborator).
    if (wasDirty.current && !isDirty) void mutatePreflight();
    wasDirty.current = isDirty;
  }, [isDirty, mutatePreflight]);

  const adopt = useCallback((next: SellDesignSubmission) => {
    setSelectedSubmission(next);
    setActionError('');
    void replaceSubmission(next);
  }, [replaceSubmission]);

  const save = async () => {
    if (saving) return;
    setSaving(true);
    setSaveError('');
    try {
      const saved = await saveDesign();
      if (!saved) setSaveError(t('sell_save_inline_error', 'The design could not be saved. Resolve the save issue and try again; nothing was submitted to the store.'));
    } catch {
      setSaveError(t('sell_save_inline_error', 'The design could not be saved. Resolve the save issue and try again; nothing was submitted to the store.'));
    } finally {
      setSaving(false);
    }
  };

  const resume = async () => {
    if (!submission || actionPending) return;
    setActionPending('resume');
    setActionError('');
    try {
      const response = await fetch(`/template-store/submissions/${submission.id}/retry`, { method: 'POST' });
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        const code = body?.error || body?.code;
        throw new Error(code === 'pairing_repair_required'
          ? t('sell_resume_pairing_error', 'Reconnect Postmill Templates in Settings, then resume this submission.')
          : code === 'destination_mismatch'
            ? isDestinationUnbound(submission)
              ? t('sell_error_destination_unbound', 'This submission was created before Postmill recorded its store account, so it cannot be resumed or refreshed. Cancel it and start a new submission.')
              : t('sell_resume_destination_error', 'This submission belongs to a different store account. Reconnect that account in Settings, then resume this submission.')
            : code === 'video_export_allowance'
              ? t('sell_resume_credits_error', 'Video-export allowance is still unavailable. Renew the allowance before resuming.')
              : body?.message || t('sell_resume_error', 'The submission could not be resumed. Check the connection and try again.'));
      }
      adopt(body as SellDesignSubmission);
    } catch (cause) {
      const current = await fetch(`/template-store/submissions/${submission.id}`)
        .then((latest) => (latest.ok ? latest.json() : null))
        .catch(() => null);
      if (current && current.status !== submission.status) adopt(current as SellDesignSubmission);
      else setActionError((cause as Error).message || t('sell_resume_error', 'The submission could not be resumed. Check the connection and try again.'));
    } finally {
      setActionPending(null);
    }
  };

  const refreshStatus = async () => {
    if (!submission || actionPending) return;
    setActionPending('status');
    setActionError('');
    try {
      const next = await polledSubmission.refresh();
      if (next) adopt(next);
    } catch {
      setActionError(t('sell_status_retry_error', 'The latest status could not be loaded. Check the connection and try again.'));
    } finally {
      setActionPending(null);
    }
  };

  const cancelSubmission = async () => {
    if (!submission || actionPending) return false;
    setActionPending('cancel');
    setActionError('');
    try {
      const response = await fetch(`/template-store/submissions/${submission.id}/cancel`, { method: 'POST' });
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        throw new Error(body?.message || body?.error_description || t('sell_cancel_error', 'The submission could not be cancelled. Check the connection and try again.'));
      }
      const legacyOutcomeUnknown = isDestinationUnbound(submission) && ['uploading', 'uncertain'].includes(submission.status);
      adopt({
        ...submission,
        status: 'cancelled',
        errorCode: legacyOutcomeUnknown ? 'upload_outcome_unknown' : undefined,
        processingError: undefined,
        destinationMismatch: undefined,
        destinationUnboundDuplicateRisk: legacyOutcomeUnknown || submission.destinationUnboundDuplicateRisk,
      });
      return true;
    } catch (cause) {
      setActionError((cause as Error).message || t('sell_cancel_error', 'The submission could not be cancelled. Check the connection and try again.'));
      return false;
    } finally {
      setActionPending(null);
    }
  };

  const resetNew = async () => {
    const unbound = isDestinationUnbound(submission);
    const legacyRisk = legacyDuplicateRisk(submission);
    const storeValidationUnknown = submission?.status === 'needs_reconciliation' && submission.errorCode === 'store_validation_unknown';
    if ((submission?.status === 'needs_reconciliation' && !storeValidationUnknown) || legacyRisk) {
      const approved = await decision.open({
        title: t('sell_reconcile_confirm_title', 'Start another submission?'),
        description: legacyRisk && submission?.status !== 'needs_reconciliation'
          ? t('sell_legacy_confirm_description', 'The store may already have a listing from this pre-upgrade submission. Check the selling dashboard first. Continuing can create a duplicate listing.')
          : t('sell_reconcile_confirm_description', 'The store may already have accepted the previous upload. Check the selling dashboard first. Continuing can create a duplicate listing if that upload was accepted.'),
        approveLabel: t('sell_reconcile_confirm_approve', 'I checked — start a new submission'),
        cancelLabel: t('cancel', 'Cancel'),
      });
      if (!approved) return;
    }
    if (unbound && submission && !submission.storeTemplateId && LEGACY_CANCELLABLE_STATUSES.has(submission.status)) {
      const cancelled = await cancelSubmission();
      if (!cancelled) return;
    }
    setStartedNew(true);
    setSelectedSubmission(null);
    setActionError('');
  };

  const retryLoad = async () => {
    setActionPending('load');
    await Promise.allSettled([
      statusQuery.mutate(),
      optionsQuery.mutate(),
      latestQuery.mutate(),
      preflightQuery.mutate(),
    ]);
    setActionPending(null);
  };

  const resourceError = optionsQuery.error || latestQuery.error || preflightQuery.error;
  const resourcesLoading = resourceEnabled && (
    optionsQuery.isLoading || preflightQuery.isLoading || (!startedNew && latestQuery.isLoading)
  );
  let screen: 'loading' | 'connect' | 'save' | 'form' | 'progress' | 'result' | 'error' = 'loading';
  if (!statusQuery.isLoading && (statusQuery.error || !statusData)) screen = 'error';
  else if (!statusQuery.isLoading && statusData && !connected) screen = 'connect';
  else if (connected && submission) screen = isActionableSubmission(submission) || waitingForUser ? 'progress' : 'result';
  else if (connected && (!designId || isDirty)) screen = 'save';
  else if (resourceError) screen = 'error';
  else if (connected && !resourcesLoading && optionsQuery.data && preflightQuery.data) screen = 'form';
  // Keep an entered form mounted (hidden) under the Save screen so a dirty
  // design never discards listing entries; saving is still required to submit.
  const showForm = screen === 'form' || (screen === 'save' && !!designId);

  const loadError = statusQuery.error
    ? t('sell_status_error', 'The store connection could not be read. Try again from the Export menu.')
    : latestQuery.error
      ? t('sell_latest_error', 'The latest submission could not be loaded. Retry to avoid missing an existing attempt.')
      : preflightQuery.error
        ? t('sell_preflight_error', 'The design readiness check could not be loaded. Retry before creating a submission.')
        : t('sell_load_error', 'The store listing options could not be loaded. Check the connection and try again.');
  const configurationError = !!statusData && (!statusData.configuration.trustedRedirect || statusData.configuration.reachabilityRequired || pairing.error === 'configuration_required' || pairing.error === 'install_unreachable');
  const preview = <Preview src={initialPreview} name={designName} outputs={doc.outputs.length} mode={doc.mode} />;
  const renders = submission?.renders || [];
  const completedRenders = renders.filter((render) => render.status === 'completed').length;
  const outputName = (outputId: string, index: number) => {
    const output = preflightQuery.data?.outputs.find((item) => item.id === outputId)
      || doc.outputs.find((item: any) => item.id === outputId);
    return output?.name || output?.formatId || (output ? `${output.width}×${output.height}` : t('sell_output_fallback', 'Format {{number}}', { number: index + 1 }));
  };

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
          {screen === 'loading' && (
            <div className="min-h-[350px] flex flex-col justify-center">
              <div className="w-[70%] h-[24px] rounded-[6px] bg-newTableBorder/50 animate-pulse" />
              <div className="mt-[16px] w-[92%] h-[12px] rounded-[4px] bg-newTableBorder/40 animate-pulse" />
              <p className="mt-[24px] text-[13px] text-newTableText">{t('sell_checking', 'Checking your design and store connection…')}</p>
            </div>
          )}
          {screen === 'error' && (
            <div className="min-h-[350px] flex flex-col justify-center" role="alert">
              <h2 className="text-[22px] font-[650] text-textColor">{t('sell_unavailable', 'Selling is unavailable right now')}</h2>
              <p className="mt-[10px] text-[13px] leading-[1.7] text-newTableText">{loadError}</p>
              <Button loading={actionPending === 'load'} className="mt-[20px] self-start" onClick={retryLoad}>{t('try_again', 'Try again')}</Button>
            </div>
          )}
          {screen === 'connect' && statusData && (
            <div className="min-h-[390px] flex flex-col justify-center max-w-[540px]">
              <div className="text-[12px] font-[650] text-btnPrimaryAccent">{t('sell_connect_step', 'One-time store connection')}</div>
              <h2 className="mt-[10px] text-[25px] font-[700] tracking-[-0.02em] text-textColor">{t('sell_connect_title', 'Connect this workspace to sell')}</h2>
              <p className="mt-[12px] text-[14px] leading-[1.7] text-newTableText">{t('sell_connect_description', 'Postmill Templates uses your organization’s store account. Pairing requests account identification and template publishing only—never buying or wallet spending.')}</p>
              {pairing.result?.reason === 'organization_mismatch' && (
                <div role="alert" className="mt-[16px] rounded-[8px] border border-priorityMedium/40 bg-priorityMedium/5 p-[14px] text-[13px] leading-[1.6] text-newTableText">
                  {t('sell_wrong_org', 'The store is signed in for another workspace. Sign out of the store, then retry Connect from this workspace.')}
                  <a className="block mt-[8px] text-btnPrimaryAccent hover:underline" href={`${storeOrigin}/auth/logout`} target="_blank" rel="noreferrer">{t('template_store_open_signout', 'Open store sign-out')}</a>
                </div>
              )}
              {(pairing.result?.reason === 'access_denied' || pairing.error === 'cancelled') && (
                <div role="alert" className="mt-[16px] rounded-[8px] border border-priorityMedium/40 bg-priorityMedium/5 p-[14px] text-[13px] leading-[1.6] text-newTableText">
                  {t('sell_pairing_denied', 'The store connection was not approved or the pairing window closed. Nothing was connected; you can retry Connect.')}
                </div>
              )}
              {pairing.error === 'start_failed' && (
                <div role="alert" className="mt-[16px] rounded-[8px] bg-dangerText/10 p-[14px] text-[13px] leading-[1.6] text-dangerText">
                  {t('template_store_start_failed', 'The store could not start pairing. Check that it is reachable and try again.')}
                </div>
              )}
              {configurationError && (
                <div role="alert" className="mt-[16px] rounded-[8px] border border-priorityMedium/40 p-[14px] text-[13px] leading-[1.6] text-newTableText">
                  {!statusData.configuration.trustedRedirect
                    ? t('template_store_redirect_mismatch', 'Add {{callback}} to FEDERATION_TRUSTED_REDIRECT_URIS. This setting replaces the built-in default, so retain any other required callback.', { callback: statusData.configuration.expectedStoreCallback })
                    : statusData.configuration.reachabilityRequired
                      ? t('template_store_reachability', 'The store must reach {{url}}. A private install cannot pair with a public store; use a public HTTPS install URL or a local store for testing.', { url: statusData.configuration.installDiscoveryUrl })
                      : t('sell_pairing_configuration_error', 'Store pairing needs configuration. Check the install URL and federation settings, then try again.')}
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
              {saveError && <div role="alert" className="mt-[16px] rounded-[6px] bg-dangerText/10 px-[12px] py-[9px] text-[12px] text-dangerText">{saveError}</div>}
              <Button className="mt-[22px] self-start" loading={saving} onClick={save}>{t('sell_save_continue', 'Save and continue')}</Button>
            </div>
          )}
          {showForm && optionsQuery.data && preflightQuery.data && (
            <div className={screen === 'save' ? 'hidden' : undefined}>
              <div role={preflightQuery.data.jobReady ? 'status' : 'alert'} className={`mb-[16px] rounded-[8px] border px-[12px] py-[10px] text-[12px] leading-[1.6] ${preflightQuery.data.jobReady ? 'border-(--positive)/40 text-newTableText' : 'border-priorityMedium/40 bg-priorityMedium/5 text-newTableText'}`}>
                <strong className="font-[600] text-textColor">{preflightQuery.data.jobReady ? t('sell_job_ready', 'Design check passed. The submission job is ready.') : t('sell_job_not_ready', 'This design is not ready to submit yet.')}</strong>
                {!preflightQuery.data.jobReady && <div className="mt-[3px]">{preflightQuery.data.jobError ? jobReadinessCopy(preflightQuery.data.jobError, t) : t('sell_job_not_ready_description', 'Review the design issues below before submitting.')}</div>}
              </div>
              <SellDesignForm
                store={store}
                options={optionsQuery.data}
                preflight={preflightQuery.data}
                storeOrigin={storeOrigin}
                onCancel={onClose}
                onDirtyChange={onDirtyChange}
                onSubmitted={(next) => { setStartedNew(false); adopt(next); }}
              />
            </div>
          )}
          {screen === 'progress' && submission && (
            <div className="min-h-[390px] flex flex-col justify-center max-w-[540px]">
              <div className="text-[12px] font-[650] text-btnPrimaryAccent">{t('sell_progress_step', 'Submission in progress')}</div>
              <div className="mt-[8px] text-[12px] font-[600] text-newTableText">{statusLabel(submission.status, t)}</div>
              <h2 className="mt-[10px] text-[25px] font-[700] tracking-[-0.02em] text-textColor">
                {unboundSubmission ? t('sell_legacy_destination_title', 'Original store account not recorded') : submission.errorCode === 'pairing_repair_required' ? t('sell_repair_title', 'Reconnect the store to continue') : isDestinationMismatch(submission) ? t('sell_destination_mismatch_title', 'This submission belongs to another store account') : submission.status === 'awaiting_credits' ? t('sell_credits_title', 'Video-export allowance is needed') : submission.status === 'uncertain' ? t('sell_uncertain_title', 'The upload outcome is uncertain') : t('sell_preparing_title', 'Preparing your design for review')}
              </h2>
              <p className="mt-[12px] text-[14px] leading-[1.7] text-newTableText">{unboundSubmission ? t('sell_legacy_destination_notice', 'This submission was created before Postmill recorded its store account. Its original account was never saved, so Postmill cannot resume it or refresh its status. Start a new submission to publish this design again.') : submission.processingError || (isDestinationMismatch(submission) ? t('sell_destination_mismatch_notice', 'This listing belongs to a different store account. Reconnect that account in Settings to refresh its status.') : t('sell_progress_description', "You can close this window. The submission continues on the server, and we'll notify you when it is accepted by the store or fails."))}</p>
              <div className="mt-[22px] flex flex-col gap-[10px]">
                {renders.map((render, index) => (
                  <div key={render.outputId} className="flex items-center justify-between gap-[12px] border-b border-newTableBorder pb-[8px] text-[12px]"><span className="text-textColor">{outputName(render.outputId, index)}</span><span className="text-newTableText">{renderStatusLabel(render.status, t)}</span></div>
                ))}
                {isActionableSubmission(submission) && renders.length > 0 && (
                  <div>
                    <div className="mb-[6px] text-[11px] text-newTableText">{t('sell_render_progress', '{{completed}} of {{total}} formats rendered', { completed: completedRenders, total: renders.length })}</div>
                    <div role="progressbar" aria-valuemin={0} aria-valuemax={renders.length} aria-valuenow={completedRenders} className="h-[4px] rounded-full bg-newTableBorder/50 overflow-hidden"><div className="h-full bg-btnPrimary transition-[width]" style={{ width: `${completedRenders / renders.length * 100}%` }} /></div>
                  </div>
                )}
                {isActionableSubmission(submission) && renders.length === 0 && <div className="h-[4px] rounded-full bg-newTableBorder/50 overflow-hidden"><div className="h-full w-1/3 bg-btnPrimary animate-pulse" /></div>}
              </div>
              {(submission.mode === 'video' || renders.length > 0) && <p className="mt-[12px] text-[11px] leading-[1.6] text-newTableText">{t('sell_temporary_renders', 'These are temporary submission renders. They are removed after intake and do not remain in your Files library.')}</p>}
              {polledSubmission.error && (
                <div role="alert" className="mt-[16px] rounded-[6px] bg-dangerText/10 px-[12px] py-[9px] text-[12px] leading-[1.6] text-dangerText">
                  {polledSubmission.stopped ? t('sell_polling_stopped', 'Automatic status updates stopped after repeated failures. Use Retry status to reconnect.') : t('sell_polling_error', 'A status refresh failed. Automatic retries are still running.')}
                  <Button secondary className="mt-[8px] h-[32px] px-[10px] text-[11px]" loading={actionPending === 'status'} onClick={refreshStatus}>{t('sell_retry_status', 'Retry status')}</Button>
                </div>
              )}
              {actionError && <div role="alert" className="mt-[16px] rounded-[6px] bg-dangerText/10 px-[12px] py-[9px] text-[12px] text-dangerText">{actionError}</div>}
              <div className="mt-[22px] flex flex-wrap gap-[10px]">
                {unboundSubmission && <Button onClick={resetNew}>{t('sell_new_attempt', 'Start a new submission')}</Button>}
                {unboundSubmission && !submission.storeTemplateId && LEGACY_CANCELLABLE_STATUSES.has(submission.status) && <Button secondary loading={actionPending === 'cancel'} onClick={cancelSubmission}>{t('sell_cancel_submission', 'Cancel submission')}</Button>}
                {waitingForUser && !unboundSubmission && !submission.storeTemplateId && <Button loading={actionPending === 'resume'} onClick={resume}>{t('sell_resume', 'Resume submission')}</Button>}
                <Button secondary onClick={onClose}>{isActionableSubmission(submission) ? t('sell_close_continue', 'Close and continue in background') : t('close', 'Close')}</Button>
              </div>
            </div>
          )}
          {screen === 'result' && submission && <ResultView submission={submission} onClose={onClose} onNew={resetNew} onRetry={refreshStatus} onResume={resume} onCancel={cancelSubmission} resuming={actionPending === 'resume'} cancelling={actionPending === 'cancel'} retrying={actionPending === 'status'} actionError={actionError || (polledSubmission.error ? t('sell_status_retry_error', 'The latest status could not be loaded. Check the connection and try again.') : '')} />}
        </div>
      </main>
    </div>
  );
};
