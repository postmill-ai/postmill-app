'use client';

import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useCallback } from 'react';
import useSWR from 'swr';
import { createFetchError, normalizePostDetailResponse } from '../utils';

export const usePostDetail = (postId: string) => {
  const fetch = useFetch();

  const load = useCallback(async (path: string) => {
    const res = await fetch(path);
    if (!res.ok) throw createFetchError('post_detail_fetch_failed', 'Failed to fetch post detail');
    return normalizePostDetailResponse(await res.json());
  }, [fetch]);

  return useSWR(postId ? `/public/v1/analytics/post/${postId}` : null, load, {
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    revalidateIfStale: false,
    refreshWhenHidden: false,
    refreshWhenOffline: false,
  });
};
