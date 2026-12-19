'use client';
import { useCallback, useMemo } from 'react';
import useSWR from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { getTimezone, isValidTimezone, newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';
import { ExistingDataContextProvider } from '@postmill-ai/frontend/components/launches/helpers/use.existing.data';
import { Integrations } from '@postmill-ai/frontend/components/launches/calendar.context';
import { Composer } from '@postmill-ai/frontend/components/composer/composer';
import { LoadingComponent } from '@postmill-ai/frontend/components/layout/loading';
import { EmptyState } from '@postmill-ai/frontend/components/ui/empty-state';
import { Button } from '@postmill-ai/react/form/button';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { ComposerNoChannelsBanner } from '@postmill-ai/frontend/components/composer/no-channels-banner';

export default function EditPostPage() {
  const fetch = useFetch();
  const params = useParams();
  const searchParams = useSearchParams();
  const router = useRouter();
  const t = useT();
  const groupId = params.id as string;
  const postId = searchParams.get('postId');
  const timezoneParam = searchParams.get('timezone');
  const timezone =
    timezoneParam && isValidTimezone(timezoneParam)
      ? timezoneParam
      : getTimezone();
  const brandId = searchParams.get('brandId');

  const loadIntegrations = useCallback(async (path: string) => {
    return (await (await fetch(path)).json()).integrations;
  }, [fetch]);

  const loadPost = useCallback(async (path: string) => {
    const response = await fetch(path);
    if (!response.ok) {
      return null;
    }
    return response.json();
  }, [fetch]);

  const { data: integrations, isLoading: integrationsLoading, mutate: mutateIntegrations } = useSWR<
    Integrations[]
  >('/integrations/list', loadIntegrations,
    {
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
      revalidateIfStale: false,
      revalidateOnMount: true,
      refreshWhenHidden: false,
      refreshWhenOffline: false,
      fallbackData: [],
    }
  );

  // Always load the full group. `postId` only selects which channel the
  // composer opens on; loading `/posts/:id` would return one channel's thread
  // under the group id, and saving that body soft-deletes every other channel.
  const { data: postData, isLoading: postLoading } = useSWR(
    groupId ? `/posts/group/${groupId}` : null,
    loadPost,
    {
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
      revalidateIfStale: false,
      revalidateOnMount: true,
      refreshWhenHidden: false,
      refreshWhenOffline: false,
    }
  );

  // Keep the context value referentially stable across unrelated page renders.
  // The composer resets its store when the existing-data object changes, so an
  // inline `{ ...postData }` would clear seeded channels on every render.
  const editData = useMemo(() => {
    const posts = postData?.posts || [];
    const postById = new Map<string, any>(
      posts.map((post: any) => [post.id, post])
    );
    const rootOf = (post: any): any => {
      let current = post;
      const seen = new Set<string>();
      while (
        current?.parentPostId &&
        postById.has(current.parentPostId) &&
        !seen.has(current.id)
      ) {
        seen.add(current.id);
        current = postById.get(current.parentPostId);
      }
      return current;
    };

    // Every root of the group is one channel. Keep them all in the composer so
    // a save resubmits the whole group instead of deleting unedited channels.
    const channelIntegrationIds = Array.from(
      new Set(
        posts
          .filter((post: any) => !post.parentPostId)
          .map(
            (post: any) =>
              (post.integration?.id || post.integrationId) as string | undefined
          )
          .filter((id: string | undefined): id is string => !!id)
      )
    );
    if (!channelIntegrationIds.length && postData?.integration) {
      channelIntegrationIds.push(postData.integration);
    }
    const connectedIntegrationIds = new Set(
      (integrations || []).map((integration) => integration.id)
    );
    const groupIntegrations = (integrations || []).filter((integration) =>
      channelIntegrationIds.includes(integration.id)
    );

    // `postId` is the channel the user opened. Resolve it through the thread
    // root so threads open the channel they belong to.
    const selectedPost = postId ? postById.get(postId) : undefined;
    const selectedRoot = selectedPost ? rootOf(selectedPost) : undefined;
    const selectedChannelId = selectedRoot
      ? selectedRoot.integration?.id || selectedRoot.integrationId
      : undefined;
    const focusedChannel = groupIntegrations.some(
      (integration) => integration.id === selectedChannelId
    )
      ? selectedChannelId
      : undefined;

    // Keep the selected root's stored integration even when it is disconnected,
    // so a detached post opened by `postId` stays in recovery scope instead of
    // falling back to the group's first (possibly connected) channel.
    const existingDataValue =
      postData && selectedChannelId
        ? { ...postData, integration: selectedChannelId }
        : postData;
    // A disconnected stored channel opens as channel-less recovery content.
    // Keep the composer's connected-channel scope empty so it seeds only the
    // detached thread into global values and saves as a fresh group; passing
    // the group's healthy channels would select them and drop the recovery.
    const isDisconnectedRecovery =
      !!existingDataValue?.integration &&
      !connectedIntegrationIds.has(existingDataValue.integration);

    return {
      focusedChannel: isDisconnectedRecovery ? undefined : focusedChannel,
      groupIntegrations: isDisconnectedRecovery ? [] : groupIntegrations,
      existingDataValue,
    };
  }, [integrations, postData, postId]);

  if (integrationsLoading || postLoading) {
    return <LoadingComponent />;
  }

  // Never blank-page: a deleted post or a since-disconnected channel both
  // used to render `null` with no way out.
  if (!postData?.posts?.length) {
    return (
      <div className="flex justify-center p-[40px]">
        <EmptyState
          className="w-full max-w-[480px]"
          title={t('post_not_found_title', 'Post not found')}
          description={t(
            'post_not_found_desc',
            'This post may have been deleted or you may not have access to it.'
          )}
          action={
            <Button onClick={() => router.push('/posts')}>
              {t('back_to_posts', 'Back to posts')}
            </Button>
          }
        />
      </div>
    );
  }

  const { focusedChannel, groupIntegrations, existingDataValue } = editData;

  const publishDate = postData.posts[0].publishDate
    ? newDayjs(postData.posts[0].publishDate, timezone)
    : undefined;

  return (
    <ExistingDataContextProvider value={existingDataValue}>
      {!integrations.length && (
        <ComposerNoChannelsBanner onAdded={mutateIntegrations} />
      )}
      <Composer
        integrations={groupIntegrations}
        allIntegrations={integrations}
        focusedChannel={focusedChannel}
        date={publishDate}
        timezone={timezone}
        brandId={brandId}
      />
    </ExistingDataContextProvider>
  );
}
