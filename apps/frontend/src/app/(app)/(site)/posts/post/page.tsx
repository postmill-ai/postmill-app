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

export default function CreatePostPage() {
  const fetch = useFetch();
  const router = useRouter();
  const searchParams = useSearchParams();

  const loadIntegrations = useCallback(async (path: string) => {
    return (await (await fetch(path)).json()).integrations;
  }, [fetch]);

  const { data: integrations, isLoading, mutate } = useSWR(
    '/integrations/list',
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
    enabled: !isLoading && integrations.length > 0,
  });

  const dateParam = searchParams.get('date');
  const timezoneParam = searchParams.get('timezone');
  const timezone =
    timezoneParam && isValidTimezone(timezoneParam)
      ? timezoneParam
      : getTimezone();
  const brandId = searchParams.get('brandId');
  const channelParam = searchParams.get('channel');
  const contentParam = searchParams.get('content');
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
  const onlyValues = contentParam
    ? [{ content: decodeURIComponent(contentParam), id: 'new' }]
    : undefined;

  const handleLoadDraft = useCallback(
    (group: string) => {
      router.push(`/posts/post/${group}`);
    },
    [router]
  );

  if (isLoading || (setParam && setsValidating)) {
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
