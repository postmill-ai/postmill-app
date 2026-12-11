'use client';

import { useCallback, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { resolveReconnectAction } from './reconnect-url';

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
  const [retryingPostId, setRetryingPostId] = useState<string | null>(null);
  const [reconnectingChannelId, setReconnectingChannelId] = useState<string | null>(null);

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
        let { customFields, isCustomFields } = channel;
        // Post rows carry only the integration table columns, so a reconnect
        // started from the calendar or post detail has no
        // `customFields`/`isCustomFields`. Those are provider metadata on the
        // org's integration list; resolve them at click time so every calendar
        // column does not subscribe to (and revalidate) that list.
        if (customFields === undefined && isCustomFields === undefined) {
          const listResponse = await fetch('/integrations/list');
          const list = listResponse.ok
            ? (await listResponse.json().catch(() => null))?.integrations
            : undefined;
          const entry = Array.isArray(list)
            ? list.find((item: { id?: string }) => item?.id === channel.id)
            : undefined;
          customFields = entry?.customFields;
          isCustomFields = entry?.isCustomFields;
        }
        const action = resolveReconnectAction({
          providerIdentifier: channel.providerIdentifier,
          integrationId: channel.id,
          providerConfigId: channel.providerConfigId,
          customFields,
          isCustomFields,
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
    [fetch, reconnectingChannelId, router, t, toaster]
  );

  return { retryPost, reconnectChannel, retryingPostId, reconnectingChannelId };
};
