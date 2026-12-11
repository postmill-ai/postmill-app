'use client';

import { useCallback, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { resolveReconnectAction } from './reconnect-url';
import { useIntegrationList } from './use.integration.list';

export interface RecoverableChannel {
  id: string;
  providerIdentifier: string;
  providerConfigId?: string | null;
  customFields?: unknown;
  isCustomFields?: boolean;
}

export const usePostRecovery = (onRecovered?: () => void) => {
  const fetch = useFetch();
  const toaster = useToaster();
  const router = useRouter();
  const t = useT();
  const { data: integrations } = useIntegrationList();
  const [retryingPostId, setRetryingPostId] = useState<string | null>(null);
  const [reconnectingChannelId, setReconnectingChannelId] = useState<string | null>(null);

  // Post rows carry only the integration table columns, so a reconnect started
  // from the calendar or post detail has no `customFields`/`isCustomFields`.
  // Resolve that provider metadata from the org's integration list by channel id.
  const integrationMetadata = useMemo(() => {
    const entries = Array.isArray(integrations) ? integrations : [];
    return entries.reduce<
      Record<string, { customFields?: unknown; isCustomFields?: boolean }>
    >((all, entry: { id?: string; customFields?: unknown; isCustomFields?: boolean }) => {
      if (entry?.id) {
        all[entry.id] = {
          customFields: entry.customFields,
          isCustomFields: entry.isCustomFields,
        };
      }
      return all;
    }, {});
  }, [integrations]);

  const retryPost = useCallback(
    async (postId: string) => {
      if (retryingPostId) return;
      setRetryingPostId(postId);
      try {
        const res = await fetch(`/posts/${postId}/retry`, { method: 'POST' });
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body.message || t('retry_failed', 'Retry failed'));
        }
        toaster.show(t('post_queued_for_retry', 'Post queued for retry'), 'success');
        onRecovered?.();
      } catch (error) {
        toaster.show(
          error instanceof Error && error.message
            ? error.message
            : t('retry_failed', 'Retry failed'),
          'warning'
        );
      } finally {
        setRetryingPostId(null);
      }
    },
    [fetch, onRecovered, retryingPostId, t, toaster]
  );

  const reconnectChannel = useCallback(
    async (channel: RecoverableChannel) => {
      if (reconnectingChannelId) return;
      setReconnectingChannelId(channel.id);
      try {
        const metadata = integrationMetadata[channel.id];
        const action = resolveReconnectAction({
          providerIdentifier: channel.providerIdentifier,
          integrationId: channel.id,
          providerConfigId: channel.providerConfigId,
          customFields: channel.customFields ?? metadata?.customFields,
          isCustomFields: channel.isCustomFields ?? metadata?.isCustomFields,
        });
        if (action.kind === 'settings') {
          router.push(action.path);
          return;
        }
        const res = await fetch(action.url);
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.err || !data.url) {
          throw new Error(
            data.message || t('could_not_connect_to_platform', 'Could not connect to the platform')
          );
        }
        window.open(data.url, '_self');
      } catch (error) {
        toaster.show(
          error instanceof Error && error.message
            ? error.message
            : t('could_not_connect_to_platform', 'Could not connect to the platform'),
          'warning'
        );
      } finally {
        setReconnectingChannelId(null);
      }
    },
    [fetch, integrationMetadata, reconnectingChannelId, router, t, toaster]
  );

  return { retryPost, reconnectChannel, retryingPostId, reconnectingChannelId };
};
