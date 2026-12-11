'use client';

import { FC, useCallback } from 'react';
import { Button } from '@postmill-ai/react/form/button';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { IntegrationFunctionError } from '@postmill-ai/frontend/components/launches/helpers/use.custom.provider.function';
import { useIntegration } from '@postmill-ai/frontend/components/launches/helpers/use.integration';
import { usePostRecovery } from '@postmill-ai/frontend/components/launches/helpers/use.post.recovery';

/**
 * Shared inline failure state for dynamic provider pickers: a retry action plus
 * the existing reconnect flow when the channel credential is dead.
 */
export const ProviderFunctionError: FC<{
  error: IntegrationFunctionError;
  onRetry: () => void;
  retrying?: boolean;
}> = ({ error, onRetry, retrying }) => {
  const t = useT();
  const { integration } = useIntegration();
  const { reconnectChannel, reconnectingChannelId } = usePostRecovery();

  const reconnect = useCallback(() => {
    if (!integration) {
      return;
    }
    reconnectChannel({
      id: integration.id,
      providerIdentifier: integration.identifier,
      providerConfigId: (integration as { providerConfigId?: string | null })
        .providerConfigId,
    });
  }, [integration, reconnectChannel]);

  return (
    <div
      role="alert"
      className="rounded-[8px] border border-newTableBorder bg-newTableHeader p-[10px]"
    >
      <p className="text-[12px] text-dangerText">
        {error.reason === 'provider' && error.detail
          ? error.detail
          : t(
              'provider_function_load_failed',
              'Could not load the options. Please try again.'
            )}
      </p>
      <div className="mt-[8px] flex flex-wrap gap-[8px]">
        <Button size="compact" secondary onClick={onRetry} loading={retrying}>
          {t('try_again', 'Try again')}
        </Button>
        {error.reconnect && integration && (
          <Button
            size="compact"
            secondary
            onClick={reconnect}
            loading={reconnectingChannelId === integration.id}
          >
            {t('reconnect_channel', 'Reconnect channel')}
          </Button>
        )}
      </div>
    </div>
  );
};
