'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  IntegrationFunctionError,
  useCustomProviderFunction,
} from '@postmill-ai/frontend/components/launches/helpers/use.custom.provider.function';

export interface UseProviderFunctionListOptions {
  /**
   * Payload sent with the provider function call. Memoize it (for example with
   * `useMemo`) when it carries a parent id, so the load effect stays stable.
   */
  data?: any;
}

/**
 * Loads a dynamic provider list (channels, boards, groups, …) and keeps the
 * failure state alongside it. Every picker uses this so a provider error shows
 * the shared error/retry UI instead of silently rendering nothing.
 */
export const useProviderFunctionList = <T = any>(
  funcName: string,
  options: UseProviderFunctionListOptions = {},
) => {
  const { get } = useCustomProviderFunction();
  const { data } = options;

  const [items, setItems] = useState<T[]>([]);
  const [error, setError] = useState<IntegrationFunctionError | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const result = await get(funcName, data);
      setItems(Array.isArray(result) ? result : []);
      setError(null);
    } catch (err) {
      setItems([]);
      setError(
        err instanceof IntegrationFunctionError
          ? err
          : new IntegrationFunctionError('Failed to fetch'),
      );
    } finally {
      setLoading(false);
    }
  }, [data, funcName, get]);

  useEffect(() => {
    load();
  }, [load]);

  return { items, error, loading, reload: load };
};
