'use client';

import { useCallback, useRef, useState } from 'react';
import { IntegrationFunctionError } from '@postmill-ai/frontend/components/launches/helpers/use.custom.provider.function';

/**
 * Runs an on-demand provider lookup (search, selection metadata) and keeps the
 * shared failure state. Retrying re-runs the last lookup, so the lookup inputs
 * can recover without the user repeating their action.
 */
export const useProviderFunctionAction = () => {
  const [error, setError] = useState<IntegrationFunctionError | null>(null);
  const [loading, setLoading] = useState(false);
  const lastAction = useRef<(() => Promise<void>) | null>(null);

  const run = useCallback(
    async (action: () => Promise<void>) => {
      lastAction.current = action;
      setLoading(true);
      setError(null);
      try {
        await action();
      } catch (err) {
        setError(
          err instanceof IntegrationFunctionError
            ? err
            : new IntegrationFunctionError('Failed to fetch'),
        );
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  const retry = useCallback(() => {
    if (lastAction.current) {
      run(lastAction.current);
    }
  }, [run]);

  return { error, loading, run, retry };
};
