'use client';

import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useCallback, useRef, useState } from 'react';

export interface PreflightFinding {
  code: string;
  severity: 'block' | 'check';
  integrationId: string;
  providerIdentifier: string;
  field?: string;
  params: Record<string, any> & { platform?: string };
}

export interface PreflightResultItem {
  integrationId: string;
  identifier: string;
  name: string;
  providerName?: string;
  platform?: string;
  valid: boolean;
  warnings: string[];
  blocks: string[];
  findings: PreflightFinding[];
  characterCount?: number;
  maximumCharacters?: number;
}

export interface PreflightResponse {
  passed: boolean;
  results: PreflightResultItem[];
  blocking: PreflightResultItem[];
}

export interface PreflightParams {
  type: string;
  posts: any[];
  date?: string;
  tags?: string;
  shortLink?: boolean;
}

export const usePreflight = () => {
  const fetch = useFetch();
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<PreflightResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requestGeneration = useRef(0);

  const runPreflight = useCallback(
    async (
      params: PreflightParams,
      options: { background?: boolean; signal?: AbortSignal } = {},
    ) => {
      const generation = ++requestGeneration.current;
      setLoading(true);
      setError(null);
      try {
        const res = await fetch('/posts/preflight', {
          method: 'POST',
          body: JSON.stringify(params),
          ...(options.background
            ? { suppressPaymentDialog: true, suppressRateLimitToast: true }
            : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        });
        if (!res.ok) {
          throw new Error('Preflight check failed');
        }
        const result: PreflightResponse = await res.json();
        if (
          generation !== requestGeneration.current ||
          options.signal?.aborted
        ) {
          return null;
        }
        setData(result);
        return result;
      } catch (err: any) {
        if (generation !== requestGeneration.current) {
          return null;
        }
        if (!options.signal?.aborted) {
          setError(err?.message || 'Preflight check failed');
          if (options.background) {
            setData(null);
          }
        }
        return null;
      } finally {
        if (generation === requestGeneration.current) {
          setLoading(false);
        }
      }
    },
    [fetch],
  );

  const reset = useCallback(() => {
    requestGeneration.current += 1;
    setData(null);
    setError(null);
    setLoading(false);
  }, []);

  return { runPreflight, loading, data, error, reset };
};
