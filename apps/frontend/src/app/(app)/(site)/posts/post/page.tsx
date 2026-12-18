'use client';
import { useCallback, useMemo, useState } from 'react';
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
import { Button } from '@postmill-ai/react/form/button';
import { shouldRetryReadError } from '@postmill-ai/frontend/components/shared/swr-read-retry';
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

const NO_MEDIA: HandoffMedia[] = [];

function handoffMediaLookupError(status: number): Error & { status: number } {
  return Object.assign(new Error('Failed to load generated media'), { status });
}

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
    const response = await fetch(
      `/files/by-ids?ids=${encodeURIComponent(mediaKey)}`
    );
    if (!response.ok) {
      throw handoffMediaLookupError(response.status);
    }
    let body: { results?: unknown };
    try {
      body = await response.json();
    } catch {
      throw handoffMediaLookupError(response.status);
    }
    if (!body || typeof body !== 'object' || !Array.isArray(body.results)) {
      throw handoffMediaLookupError(response.status);
    }
    const files = body.results.filter(
      (file): file is HandoffMedia =>
        !!file &&
        typeof file === 'object' &&
        typeof (file as HandoffMedia).id === 'string' &&
        typeof (file as HandoffMedia).path === 'string'
    );
    const byId = new Map(files.map((file) => [file.id, file]));
    return mediaIds
      .map((id) => byId.get(id))
      .filter((file): file is HandoffMedia => !!file)
      .map((file) => ({ id: file.id, path: file.path }));
  }, [fetch, mediaIds, mediaKey]);

  const [bypassedMediaKey, setBypassedMediaKey] = useState<string | null>(
    null
  );
  const continueWithoutMedia = !!mediaKey && bypassedMediaKey === mediaKey;

  const {
    data: media,
    error: mediaError,
    isLoading: isMediaLoading,
    mutate: mutateMedia,
  } = useSWR<HandoffMedia[]>(
    mediaKey ? ['composer-handoff-media', mediaKey] : null,
    loadHandoffMedia,
    {
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
      revalidateIfStale: false,
      revalidateOnMount: true,
      refreshWhenHidden: false,
      refreshWhenOffline: false,
      shouldRetryOnError: shouldRetryReadError,
    }
  );

  const resolvedMedia = continueWithoutMedia ? NO_MEDIA : media;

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
    const mediaById = new Map((resolvedMedia || []).map((file) => [file.id, file]));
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
  }, [handoff, contentParam, mediaIds, resolvedMedia]);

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

  if (
    isLoading ||
    (!continueWithoutMedia && isMediaLoading) ||
    (setParam && setsValidating)
  ) {
    return <LoadingComponent />;
  }

  if (mediaKey && !continueWithoutMedia && !media) {
    if (!mediaError) {
      return <LoadingComponent />;
    }
    return (
      <EmptyState
        title={t(
          'generator_media_load_failed_title',
          "Couldn't load generated media"
        )}
        description={t(
          'generator_media_load_failed_description',
          "The images attached to this post couldn't be loaded. Retry, or continue without them."
        )}
        action={
          <div className="flex flex-wrap items-center justify-center gap-[8px]">
            <Button onClick={() => mutateMedia()}>
              {t('retry', 'Retry')}
            </Button>
            <Button
              secondary
              onClick={() => setBypassedMediaKey(mediaKey)}
            >
              {t('continue_without_media', 'Continue without media')}
            </Button>
          </div>
        }
      />
    );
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
