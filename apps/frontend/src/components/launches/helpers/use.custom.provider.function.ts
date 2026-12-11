import { useIntegration } from '@postmill-ai/frontend/components/launches/helpers/use.integration';
import { useCallback } from 'react';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';

export type IntegrationFunctionErrorReason =
  | 'auth'
  | 'rate_limit'
  | 'provider'
  | 'unknown';

export interface IntegrationFunctionErrorOptions {
  reason?: IntegrationFunctionErrorReason;
  retryable?: boolean;
  reconnect?: boolean;
  status?: number;
  /** Server-supplied cause from the provider, when it exposed one. */
  detail?: string;
}

/**
 * Typed failure for a dynamic provider function call. Mirrors the structured
 * body returned by `ToolCallErrorFilter` so channel pickers can distinguish a
 * dead credential (reconnect) from a retryable provider/transport failure.
 */
export class IntegrationFunctionError extends Error {
  readonly reason: IntegrationFunctionErrorReason;
  readonly retryable: boolean;
  readonly reconnect: boolean;
  readonly status?: number;
  readonly detail?: string;

  constructor(message: string, options: IntegrationFunctionErrorOptions = {}) {
    super(message);
    this.name = 'IntegrationFunctionError';
    this.reason = options.reason || 'unknown';
    this.retryable = options.retryable !== false;
    this.reconnect = options.reconnect === true || this.reason === 'auth';
    this.status = options.status;
    this.detail = options.detail;
  }
}

export const useCustomProviderFunction = () => {
  const { integration } = useIntegration();
  const integrationId = integration?.id;
  const fetch = useFetch();
  const get = useCallback(
    async (funcName: string, customData?: any) => {
      if (!integrationId) throw new Error('No integration selected');
      const load = await fetch('/integrations/function', {
        method: 'POST',
        body: JSON.stringify({
          name: funcName,
          id: integrationId,
          data: customData,
        }),
      });
      if (load.status > 299 || load.status < 200) {
        const body = await load.json().catch(() => ({}));
        // Keep the release's stable message so routine provider failures stay
        // filtered out of Sentry; carry the server cause separately for UI use.
        throw new IntegrationFunctionError('Failed to fetch', {
          reason: body?.reason,
          retryable: body?.retryable,
          reconnect: body?.reconnect,
          status: load.status,
          detail:
            typeof body?.message === 'string' ? body.message : undefined,
        });
      }
      return load.json();
    },
    [integrationId, fetch]
  );
  return {
    get,
  };
};
