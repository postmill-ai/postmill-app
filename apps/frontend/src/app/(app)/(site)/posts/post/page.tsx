'use client';
import { useCallback } from 'react';
import useSWR from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useSearchParams, useRouter } from 'next/navigation';
import { Composer } from '@postmill-ai/frontend/components/composer/composer';
import { LoadingComponent } from '@postmill-ai/frontend/components/layout/loading';
import { getTimezone, isValidTimezone, newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';
import { useGuidedTourRegistration } from '@postmill-ai/frontend/components/guided-tour/registration';
import { CREATE_POST_TOUR } from '@postmill-ai/frontend/components/guided-tour/definitions';
import { ComposerNoChannelsBanner } from '@postmill-ai/frontend/components/composer/no-channels-banner';

// Generator handoffs pass already-saved pictures as `image` JSON. Keep the
// composer usable when the param is absent or malformed instead of crashing the
// new-post page.
function parseHandoffMedia(value: string | null): Array<{ id: string; path: string }> {
  if (!value) {
    return [];
  }

  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter(
      (media): media is { id: string; path: string } =>
        typeof media?.id === 'string' && typeof media?.path === 'string'
    );
  } catch {
    return [];
  }
}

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
  const imageParam = searchParams.get('image');

  const date = dateParam ? newDayjs(dateParam, timezone) : undefined;
  const selectedChannels = channelParam ? [channelParam] : undefined;
  const media = parseHandoffMedia(imageParam);
  const onlyValues = contentParam
    ? [
        {
          content: decodeURIComponent(contentParam),
          id: 'new',
          ...(media.length ? { image: media } : {}),
        },
      ]
    : undefined;

  const handleLoadDraft = useCallback(
    (group: string) => {
      router.push(`/posts/post/${group}`);
    },
    [router]
  );

  if (isLoading) {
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
        onLoadDraft={handleLoadDraft}
      />
    </>
  );
}
