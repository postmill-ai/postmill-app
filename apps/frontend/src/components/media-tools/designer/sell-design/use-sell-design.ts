import { useCallback, useEffect, useRef, useState } from 'react';
import useSWR from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';

export interface SellDesignPreflight {
  jobReady: boolean;
  jobError?: string;
  docVersion: number;
  mode: 'image' | 'video';
  outputs: Array<{
    id: string;
    name?: string;
    formatId?: string;
    width: number;
    height: number;
    pageCount: number;
  }>;
  rights: {
    stock: boolean;
    customFonts: boolean;
    fontFamilies: string[];
    externalHosts: string[];
  };
  missingAssets: string[];
  videoExports: { required: number; available: number | null };
}

export interface SellDesignSubmission {
  id: string;
  status: string;
  storeTemplateId?: string;
  storeOrigin: string;
  name: string;
  mode?: 'image' | 'video';
  metadata?: any;
  processingError?: string;
  errorCode?: string;
  destinationMismatch?: boolean;
  destinationUnbound?: boolean;
  destinationUnboundDuplicateRisk?: boolean;
  renders?: Array<{ outputId: string; status: string; bytes: number }>;
  listing?: any;
}

const ACTIONABLE_STATUSES = new Set([
  'queued',
  'rendering',
  'packaging',
  'ready',
  'uploading',
  'submitted',
  'processing',
]);

export const isDestinationUnbound = (
  submission?: Pick<SellDesignSubmission, 'destinationUnbound'> | null
) => submission?.destinationUnbound === true;

export const isDestinationMismatch = (
  submission?: Pick<SellDesignSubmission, 'errorCode' | 'destinationMismatch' | 'destinationUnbound'> | null
) => !!submission && !isDestinationUnbound(submission)
  && (submission.destinationMismatch === true || submission.errorCode === 'destination_mismatch');

export const isInProgressStatus = (status?: string | null) =>
  !!status && ACTIONABLE_STATUSES.has(status);

export const isActionableSubmission = (submission?: Pick<SellDesignSubmission, 'status' | 'errorCode' | 'destinationMismatch' | 'destinationUnbound'> | null) =>
  !!submission
  && isInProgressStatus(submission.status)
  && submission.errorCode !== 'pairing_repair_required'
  && !isDestinationMismatch(submission)
  && !isDestinationUnbound(submission);

const readJson = async (fetcher: ReturnType<typeof useFetch>, url: string) => {
  const response = await fetcher(url);
  if (!response.ok) throw new Error(`Request failed: ${response.status}`);
  return response.json();
};

export function useSellDesignOptions(enabled: boolean) {
  const fetch = useFetch();
  return useSWR(enabled ? '/template-store/options' : null, (url: string) => readJson(fetch, url));
}

export function useSellDesignLatest(designId: string | null | undefined, enabled: boolean) {
  const fetch = useFetch();
  return useSWR<SellDesignSubmission | null>(
    enabled && designId ? `/template-store/designs/${designId}/latest` : null,
    async (url: string) => {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`Request failed: ${response.status}`);
      const body = await response.text();
      return body.trim() ? JSON.parse(body) as SellDesignSubmission : null;
    }
  );
}

export function useSellDesignPreflight(designId: string | null | undefined, enabled: boolean) {
  const fetch = useFetch();
  return useSWR<SellDesignPreflight>(
    enabled && designId ? `/template-store/designs/${designId}/preflight` : null,
    (url: string) => readJson(fetch, url)
  );
}

export function useSellDesignSubmission(submission: SellDesignSubmission | null, poll: boolean) {
  const fetch = useFetch();
  const id = submission?.id;
  const [failureState, setFailureState] = useState<{ id?: string; count: number; stopped: boolean }>({ id, count: 0, stopped: false });
  const startedAt = useRef<{ id?: string; at: number | null }>({ id, at: null });
  const failureCount = failureState.id === id ? failureState.count : 0;
  const stopped = failureState.id === id && failureState.stopped;
  const pendingVisibleRetry = useRef<(() => void) | null>(null);

  useEffect(() => () => {
    if (pendingVisibleRetry.current) {
      document.removeEventListener('visibilitychange', pendingVisibleRetry.current);
      pendingVisibleRetry.current = null;
    }
  }, []);

  const pollingDelay = () => {
    if (startedAt.current.id !== id) startedAt.current = { id, at: null };
    if (startedAt.current.at === null) startedAt.current.at = Date.now();
    return Date.now() - startedAt.current.at >= 60_000 ? 10_000 : 2_000;
  };

  const query = useSWR<SellDesignSubmission>(
    id ? `/template-store/submissions/${id}` : null,
    async (url: string) => (await readJson(fetch, url)) as SellDesignSubmission,
    {
      fallbackData: submission || undefined,
      refreshInterval: (latest) => {
        const current = latest || submission;
        if (!poll || stopped || !isActionableSubmission(current)) return 0;
        return pollingDelay();
      },
      revalidateOnMount: poll && !stopped,
      revalidateIfStale: poll && !stopped,
      revalidateOnFocus: false,
      shouldRetryOnError: true,
      onErrorRetry: (_error, _key, _config, revalidate, { retryCount }) => {
        if (!poll || stopped || retryCount >= 3 || !isActionableSubmission(submission)) return;
        window.setTimeout(() => {
          if (!document.hidden) {
            void revalidate({ retryCount });
            return;
          }
          // The retry fired while the tab is hidden — do not drop it; run it
          // once the tab becomes visible again.
          if (pendingVisibleRetry.current) return;
          const onVisible = () => {
            if (document.hidden) return;
            document.removeEventListener('visibilitychange', onVisible);
            pendingVisibleRetry.current = null;
            void revalidate({ retryCount });
          };
          pendingVisibleRetry.current = onVisible;
          document.addEventListener('visibilitychange', onVisible);
        }, pollingDelay());
      },
      isPaused: () => document.hidden,
      onSuccess: () => {
        setFailureState((current) => current.id === id && current.count === 0 ? current : { id, count: 0, stopped: false });
      },
      onError: () => {
        setFailureState((current) => {
          const count = (current.id === id ? current.count : 0) + 1;
          return { id, count, stopped: count >= 3 };
        });
      },
    }
  );

  const { mutate } = query;

  const refresh = useCallback(async () => {
    setFailureState({ id, count: 0, stopped: false });
    return mutate(undefined, { throwOnError: true });
  }, [id, mutate]);

  const replace = useCallback(async (next: SellDesignSubmission) => {
    setFailureState({ id, count: 0, stopped: false });
    await mutate(next, { revalidate: false });
  }, [id, mutate]);

  return {
    data: query.data,
    error: query.error,
    isValidating: query.isValidating,
    failureCount,
    stopped,
    refresh,
    replace,
  };
}
