'use client';
import { useCallback, useMemo } from 'react';
import useSWR from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useSearchParams, useRouter } from 'next/navigation';
import { Composer } from '@postmill-ai/frontend/components/composer/composer';
import { LoadingComponent } from '@postmill-ai/frontend/components/layout/loading';
import { getTimezone, isValidTimezone, newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';
import { useGuidedTourRegistration } from '@postmill-ai/frontend/components/guided-tour/registration';
import { CREATE_POST_TOUR } from '@postmill-ai/frontend/components/guided-tour/definitions';
import { ComposerNoChannelsBanner } from '@postmill-ai/frontend/components/composer/no-channels-banner';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { EmptyState } from '@postmill-ai/frontend/components/ui/empty-state';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { readGeneratorHandoff } from '@postmill-ai/frontend/components/launches/generator/generator.handoff';

// useSearchParams() already decodes the URL once. Handoff callers encode their
// content an extra time, so decode it here — but a crafted/truncated link can
// still contain a lone percent escape, which must not crash the page.
function decodeContentParam(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
type HandoffMedia = { id: string; path: string };

// Generator handoffs pass already-saved file ids as a comma-separated `image`
// param. The path is resolved server-side from the org's media library, so a
// crafted link cannot preload an arbitrary remote or local path.
function parseHandoffMediaIds(value: string | null): string[] {
  if (!value) {
    return [];
  }

  const ids = value
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  return [...new Set(ids)].slice(0, 100);
}

export default function CreatePostPage() {
  const fetch = useFetch();
  const router = useRouter();
  const searchParams = useSearchParams();
  const permissions = usePermissions();
  const t = useT();
  const canCreate =
    !permissions.isResolved || permissions.hasPermission('posts', 'create');

  const loadIntegrations = useCallback(async (path: string) => {
    return (await (await fetch(path)).json()).integrations;
  }, [fetch]);

  const { data: integrations, isLoading, mutate } = useSWR(
    canCreate ? '/integrations/list' : null,
    loadIntegrations,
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

  useGuidedTourRegistration({
    definition: CREATE_POST_TOUR,
    enabled: canCreate && !isLoading && integrations.length > 0,
  });

  const dateParam = searchParams.get('date');
  const timezoneParam = searchParams.get('timezone');
  const timezone =
    timezoneParam && isValidTimezone(timezoneParam)
      ? timezoneParam
      : getTimezone();
  const brandId = searchParams.get('brandId');
  const channelParam = searchParams.get('channel');
  const handoffParam = searchParams.get('handoff');
  const contentParam = searchParams.get('content');
  const imageParam = searchParams.get('image');

  const { handoff, mediaIds } = useMemo(() => {
    const stored = readGeneratorHandoff(handoffParam);
    return {
      handoff: stored,
      mediaIds: parseHandoffMediaIds(
        stored ? stored.flatMap((post) => post.imageIds).join(',') : imageParam
      ),
    };
  }, [handoffParam, imageParam]);
  const mediaKey = mediaIds.join(',');

  const loadHandoffMedia = useCallback(async (): Promise<HandoffMedia[]> => {
    try {
      const response = await fetch(
        `/files/by-ids?ids=${encodeURIComponent(mediaKey)}`
      );
      if (!response.ok) {
        return [];
      }
      const body = (await response.json()) as { results?: HandoffMedia[] };
      const files = Array.isArray(body.results) ? body.results : [];
      const byId = new Map(files.map((file) => [file.id, file]));
      return mediaIds
        .map((id) => byId.get(id))
        .filter((file): file is HandoffMedia => !!file)
        .map((file) => ({ id: file.id, path: file.path }));
    } catch {
      return [];
    }
  }, [fetch, mediaIds, mediaKey]);

  const { data: media, isLoading: isMediaLoading } = useSWR<HandoffMedia[]>(
    mediaKey ? ['composer-handoff-media', mediaKey] : null,
    loadHandoffMedia,
    {
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
      revalidateIfStale: false,
      revalidateOnMount: true,
      refreshWhenHidden: false,
      refreshWhenOffline: false,
    }
  );

  const setParam = searchParams.get('set');
  const loadSets = useCallback(async (path: string) => {
    return (await fetch(path)).json();
  }, [fetch]);

  // Refetch on every mount: the calendar picks from a fresh list, so a Set
  // created or edited since an earlier `?set=` visit must not come from cache.
  const { data: sets, isValidating: setsValidating } = useSWR(
    setParam ? '/sets' : null,
    loadSets,
    {
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
      revalidateIfStale: false,
      revalidateOnMount: true,
      refreshWhenHidden: false,
      refreshWhenOffline: false,
    }
  );

  // Memoise on the stored string so a revalidation never hands the composer a
  // new object (its init effect resets the store when `set` changes).
  const setContent: string | undefined = Array.isArray(sets)
    ? sets.find((s: { id: string }) => s.id === setParam)?.content
    : undefined;
  const set = useMemo(() => {
    if (!setContent) return undefined;
    try {
      return JSON.parse(setContent);
    } catch {
      return undefined;
    }
  }, [setContent]);

  const date = dateParam ? newDayjs(dateParam, timezone) : undefined;
  const selectedChannels = channelParam ? [channelParam] : undefined;
  // The composer's setup effect lists `onlyValues` in its dependencies and
  // resets + re-seeds the editor when it changes identity. Keep this array
  // stable across unrelated re-renders (e.g. an integrations SWR mutate) so a
  // user's edits are not discarded. `media` must stay in the dependencies: it
  // resolves from the by-ids lookup after the first render, and leaving it out
  // would freeze the image-less first value. Its SWR entry disables
  // revalidation, so it keeps its identity across ordinary re-renders.
  const onlyValues = useMemo(() => {
    const posts = handoff?.length
      ? handoff
      : contentParam
        ? [{ content: decodeContentParam(contentParam), imageIds: mediaIds }]
        : undefined;
    const mediaById = new Map((media || []).map((file) => [file.id, file]));
    return posts?.map((post) => {
      const image = post.imageIds
        .map((id) => mediaById.get(id))
        .filter((file): file is HandoffMedia => !!file);
      return {
        content: post.content,
        id: 'new',
        ...(image.length ? { image } : {}),
      };
    });
  }, [handoff, contentParam, mediaIds, media]);

  const handleLoadDraft = useCallback(
    (group: string) => {
      router.push(`/posts/post/${group}`);
    },
    [router]
  );

  if (!canCreate) {
    return (
      <EmptyState
        title={t(
          'post_create_permission_denied',
          'You do not have permission to create posts.'
        )}
      />
    );
  }

  if (isLoading || isMediaLoading || (setParam && setsValidating)) {
    return <LoadingComponent />;
  }

  return (
    <>
      {!integrations.length && <ComposerNoChannelsBanner onAdded={mutate} />}
      <Composer
        integrations={integrations}
        allIntegrations={integrations}
        date={date}
        timezone={timezone}
        brandId={brandId}
        selectedChannels={selectedChannels}
        onlyValues={onlyValues}
        set={set}
        onLoadDraft={handleLoadDraft}
      />
    </>
  );
}
