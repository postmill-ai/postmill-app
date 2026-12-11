'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  IntegrationFunctionError,
  useCustomProviderFunction,
} from '@postmill-ai/frontend/components/launches/helpers/use.custom.provider.function';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

export interface UseProviderFunctionListOptions {
  /**
   * Payload sent with the provider function call. Memoize it (for example with
   * `useMemo`) when it carries a parent id, so the load effect stays stable.
   */
  data?: any;
  /** Skip the call until the parent selection exists. */
  enabled?: boolean;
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
  const t = useT();
  const { data, enabled = true } = options;

  const [items, setItems] = useState<T[]>([]);
  const [error, setError] = useState<IntegrationFunctionError | null>(null);
  const [loading, setLoading] = useState(enabled);

  const load = useCallback(async () => {
    if (!enabled) {
      setItems([]);
      setError(null);
      setLoading(false);
      return;
    }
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
          : new IntegrationFunctionError(
              t(
                'provider_function_load_failed',
                'Could not load the options. Please try again.',
              ),
            ),
      );
    } finally {
      setLoading(false);
    }
  }, [data, enabled, funcName, get, t]);

  useEffect(() => {
    load();
  }, [load]);

  return { items, error, loading, reload: load };
};
