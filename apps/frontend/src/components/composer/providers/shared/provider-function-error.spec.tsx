import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  reconnectChannel: vi.fn(),
  reconnectingChannelId: null as string | null,
  retry: vi.fn(),
  integration: { id: 'int-1', identifier: 'slack' },
}));

vi.mock(
  '@postmill-ai/frontend/components/launches/helpers/use.integration',
  () => ({
    useIntegration: () => ({ integration: mocks.integration }),
  }),
);

vi.mock(
  '@postmill-ai/frontend/components/launches/helpers/use.post.recovery',
  () => ({
    usePostRecovery: () => ({
      reconnectChannel: mocks.reconnectChannel,
      reconnectingChannelId: mocks.reconnectingChannelId,
    }),
  }),
);

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

import { IntegrationFunctionError } from '@postmill-ai/frontend/components/launches/helpers/use.custom.provider.function';
import { ProviderFunctionError } from './provider-function-error';

describe('ProviderFunctionError', () => {
  beforeEach(() => {
    mocks.reconnectChannel.mockReset();
    mocks.retry.mockReset();
    mocks.reconnectingChannelId = null;
  });

  afterEach(() => {
    cleanup();
  });

  it('retries and offers reconnect for an auth failure', () => {
    render(
      <ProviderFunctionError
        error={
          new IntegrationFunctionError(
            'The connection to Slack needs to be reconnected.',
            { reason: 'auth' },
          )
        }
        onRetry={mocks.retry}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(mocks.retry).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Reconnect channel' }));
    expect(mocks.reconnectChannel).toHaveBeenCalledWith({
      id: 'int-1',
      providerIdentifier: 'slack',
    });
  });

  it('does not offer reconnect for a provider rejection', () => {
    render(
      <ProviderFunctionError
        error={
          new IntegrationFunctionError('Slack channels failed: missing_scope', {
            reason: 'provider',
            retryable: false,
          })
        }
        onRetry={mocks.retry}
      />,
    );

    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(
      screen.queryByRole('button', { name: 'Reconnect channel' }),
    ).toBeNull();
  });
});
