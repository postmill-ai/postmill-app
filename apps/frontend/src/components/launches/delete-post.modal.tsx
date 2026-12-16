'use client';

import { FC, useCallback, useRef, useState } from 'react';
import useSWR from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { Button } from '@postmill-ai/react/form/button';
import { LoadingRows } from '@postmill-ai/frontend/components/ui/loading-rows';

type DeletionChannel = {
  integrationId: string;
  providerIdentifier: string;
  providerVersion: string;
  channelName: string;
  releaseCount: number;
  supported: boolean;
  reason?: string;
  reasonCode?: 'no_releases' | 'missing_release_id' | 'recurring_series' | 'unsupported_provider' | 'legacy_comment_id';
};

type DeletionPreview = {
  group: string;
  canDelete: boolean;
  releaseCount: number;
  channels: DeletionChannel[];
};

type ReleaseResult = {
  postId: string;
  status: 'deleted' | 'already_deleted' | 'failed';
  code?: string;
  message?: string;
};

type ChannelResult = DeletionChannel & {
  status: 'deleted' | 'already_deleted' | 'partial' | 'failed';
  releases: ReleaseResult[];
};

type DeletionResult = {
  outcome: 'deleted' | 'partial' | 'failed' | 'already_deleted';
  localDeleted: boolean;
  channels: ChannelResult[];
};

const useDeletionCapabilities = (group: string) => {
  const fetch = useFetch();
  const load = useCallback(async () => {
    const response = await fetch(`/posts/group/${group}/deletion-capabilities`);
    if (!response.ok) throw new Error('failed_to_load_deletion_capabilities');
    return response.json() as Promise<DeletionPreview>;
  }, [fetch, group]);
  return useSWR(`/posts/group/${group}/deletion-capabilities`, load);
};

export const DeletePostModal: FC<{
  group: string;
  close: () => void;
  onDeleted: () => void;
  onRemoveLocal: () => void;
}> = ({ group, close, onDeleted, onRemoveLocal }) => {
  const t = useT();
  const fetch = useFetch();
  const toaster = useToaster();
  const { data, error, isLoading } = useDeletionCapabilities(group);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [result, setResult] = useState<DeletionResult | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);

  const deleteFromPlatforms = useCallback(async () => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setRequestError(null);
    try {
      const response = await fetch(`/posts/${group}/remote`, { method: 'DELETE' });
      if (!response.ok) {
        setRequestError(
          t(
            'remote_delete_request_failed',
            'The deletion could not be started. Refresh the channel list and try again.'
          )
        );
        return;
      }
      const nextResult = (await response.json()) as DeletionResult;
      if (nextResult.outcome === 'deleted' || nextResult.outcome === 'already_deleted') {
        toaster.show(t('remote_delete_success', 'Post deleted from the platforms and Postmill'), 'success');
        onDeleted();
        return;
      }
      setResult(nextResult);
    } catch {
      setRequestError(
        t('remote_delete_request_failed', 'The deletion could not be started. Refresh the channel list and try again.')
      );
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }, [fetch, group, onDeleted, t, toaster]);

  const channels: Array<DeletionChannel | ChannelResult> =
    result?.channels || data?.channels || [];
  const failed = result?.outcome === 'partial' || result?.outcome === 'failed';
  const statusLabel = (status: ChannelResult['status']) => {
    if (status === 'deleted') return t('deleted', 'Deleted');
    if (status === 'already_deleted') return t('already_deleted', 'Already deleted');
    if (status === 'partial') return t('partially_deleted', 'Partially deleted');
    return t('not_deleted', 'Not deleted');
  };

  return (
    <div className="flex flex-col gap-[20px] text-textColor">
      <div className="flex flex-col gap-[6px]">
        <h2 className="text-[20px] font-[600]">
          {failed
            ? t('remote_delete_needs_attention', 'Some platform deletions need attention')
            : t('delete_from_platforms_too', 'Delete from platforms too?')}
        </h2>
        <p className="text-[14px] leading-[21px] text-newTableText">
          {failed
            ? t(
                'remote_delete_partial_explanation',
                'Successful platform deletions cannot be undone. The post remains in Postmill so you can retry the failed channels.'
              )
            : t(
                'remote_delete_confirmation',
                'Permanently delete {{count}} published releases from Postmill and every supported platform. This cannot be undone.',
                { count: data?.releaseCount ?? 0 }
              )}
        </p>
      </div>

      {isLoading && <LoadingRows rows={3} columns={2} />}
      {!!error && !isLoading && (
        <p role="alert" className="text-[14px] text-dangerText">
          {t('deletion_capabilities_failed', 'Could not check platform deletion availability. Close and try again.')}
        </p>
      )}
      {requestError && <p role="alert" className="text-[14px] text-dangerText">{requestError}</p>}

      {channels.length > 0 && (
        <div className="border border-newTableBorder rounded-[12px] divide-y divide-newTableBorder overflow-hidden">
          {channels.map((channel) => {
            const failedRelease = 'releases' in channel
              ? channel.releases.find((release) => release.status === 'failed')
              : undefined;
            return (
              <div key={channel.integrationId} className="px-[14px] py-[12px] flex flex-col gap-[3px]">
                <div className="flex items-start justify-between gap-[12px]">
                  <div className="min-w-0">
                    <div className="text-[14px] font-[600] break-words">{channel.channelName}</div>
                    <div className="text-[12px] text-newTableText">{channel.providerIdentifier}@{channel.providerVersion}</div>
                  </div>
                  <div className={`text-[12px] font-[600] shrink-0 ${failedRelease ? 'text-dangerText' : channel.supported ? 'text-(--positive)' : 'text-newTableText'}`}>
                    {'status' in channel
                      ? statusLabel(channel.status)
                      : channel.supported
                        ? t('supported_status', 'Supported')
                        : t('unavailable', 'Unavailable')}
                  </div>
                </div>
                {!channel.supported && channel.reasonCode && (
                  <div className="text-[13px] text-newTableText">
                    {t(`remote_delete_reason_${channel.reasonCode}`, channel.reason || '')}
                  </div>
                )}
                {failedRelease?.code && (
                  <div className="text-[13px] text-dangerText">
                    {t(`remote_delete_error_${failedRelease.code}`, failedRelease.message || '')}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {!result && data && !data.canDelete && (
        <div className="flex flex-col gap-[8px] text-[13px] text-newTableText">
          <p>{t('remote_delete_unavailable_explanation', 'Delete from platforms is unavailable for this group. You can still remove it from Postmill only.')}</p>
          <Button secondary onClick={onRemoveLocal} disabled={submitting}>
            {t('remove_from_postmill_only', 'Remove from Postmill only')}
          </Button>
        </div>
      )}

      <div className="flex items-center justify-end gap-[10px]">
        <Button secondary onClick={close} disabled={submitting}>
          {result ? t('close', 'Close') : t('cancel', 'Cancel')}
        </Button>
        {failed ? (
          <Button danger loading={submitting} onClick={deleteFromPlatforms}>
            {t('retry_failed_deletions', 'Retry failed deletions')}
          </Button>
        ) : data?.canDelete ? (
          <Button danger loading={submitting} onClick={deleteFromPlatforms}>
            {t('delete_everywhere', 'Delete everywhere')}
          </Button>
        ) : null}
      </div>
    </div>
  );
};
