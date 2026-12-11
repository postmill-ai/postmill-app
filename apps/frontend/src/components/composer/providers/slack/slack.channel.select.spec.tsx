import React from 'react';
import { cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FormProvider, useForm } from 'react-hook-form';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  reconnectChannel: vi.fn(),
  reconnectingChannelId: null as string | null,
  integration: {
    id: 'int-1',
    identifier: 'slack',
    providerConfigId: 'config-1',
  },
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));

vi.mock(
  '@postmill-ai/frontend/components/launches/helpers/use.integration',
  () => ({
    useIntegration: () => ({
      integration: mocks.integration,
    }),
  })
);

vi.mock(
  '@postmill-ai/frontend/components/launches/helpers/use.post.recovery',
  () => ({
    usePostRecovery: () => ({
      reconnectChannel: mocks.reconnectChannel,
      reconnectingChannelId: mocks.reconnectingChannelId,
    }),
  })
);

vi.mock(
  '@postmill-ai/frontend/components/launches/helpers/use.values',
  () => ({
    useSettings: () => ({ getValues: () => ({}) }),
  })
);

const translate = (_key: string, fallback: string) => fallback || _key;

vi.mock(
  '@postmill-ai/react/translation/get.transation.service.client',
  () => ({
    useT: () => translate,
  })
);

import { useCustomProviderFunction } from '@postmill-ai/frontend/components/launches/helpers/use.custom.provider.function';
import { SlackChannelSelect } from './slack.channel.select';

const errorResponse = (body: unknown) => ({
  status: 502,
  json: vi.fn().mockResolvedValue(body),
});

const renderPicker = () => {
  const Picker = () => {
    const form = useForm();
    return (
      <FormProvider {...form}>
        <SlackChannelSelect name="channel" onChange={vi.fn()} />
      </FormProvider>
    );
  };
  return render(<Picker />);
};

describe('SlackChannelSelect', () => {
  beforeEach(() => {
    mocks.fetch.mockReset();
    mocks.reconnectChannel.mockReset();
    mocks.reconnectingChannelId = null;
  });

  afterEach(() => {
    cleanup();
  });

  it('shows a failed channel load with retry instead of rendering nothing', async () => {
    mocks.fetch
      .mockResolvedValueOnce(
        errorResponse({
          error: 'TOOL_CALL_FAILED',
          reason: 'provider',
          message: 'Slack channels failed: missing_scope',
          retryable: true,
          reconnect: false,
        })
      )
      .mockResolvedValueOnce({
        status: 200,
        json: vi.fn().mockResolvedValue([{ id: 'C1', name: 'general' }]),
      });

    renderPicker();

    expect((await screen.findByRole('alert')).textContent).toContain(
      'Slack channels failed: missing_scope'
    );
    expect(
      screen.getByRole('button', { name: 'Try again' })
    ).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await screen.findByRole('combobox')).toBeTruthy();
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(mocks.reconnectChannel).not.toHaveBeenCalled();
  });

  it('offers a reconnect action when the channel needs reauthorization', async () => {
    mocks.fetch.mockResolvedValueOnce({
      status: 409,
      json: vi.fn().mockResolvedValue({
        error: 'TOOL_CALL_FAILED',
        reason: 'auth',
        message: 'The connection to Slack needs to be reconnected.',
        retryable: true,
        reconnect: true,
      }),
    });

    renderPicker();

    expect((await screen.findByRole('alert')).textContent).toContain(
      'Could not load Slack channels. Please try again.'
    );

    fireEvent.click(
      screen.getByRole('button', { name: 'Reconnect channel' })
    );

    expect(mocks.reconnectChannel).toHaveBeenCalledWith({
      id: 'int-1',
      providerIdentifier: 'slack',
      providerConfigId: 'config-1',
    });
  });

  it('falls back to a generic message when the request rejects without a typed body', async () => {
    mocks.fetch.mockRejectedValueOnce(new Error('network down'));

    renderPicker();

    expect((await screen.findByRole('alert')).textContent).toContain(
      'Could not load Slack channels. Please try again.'
    );
    expect(
      screen.getByRole('button', { name: 'Try again' })
    ).toBeTruthy();
  });

  it('keeps the stable fetch message and carries the server detail', async () => {
    mocks.fetch.mockResolvedValueOnce({
      status: 502,
      json: vi.fn().mockResolvedValue({
        error: 'TOOL_CALL_FAILED',
        reason: 'unknown',
        message: 'Could not reach Slack. Try again.',
        retryable: true,
      }),
    });

    const { result } = renderHook(() => useCustomProviderFunction());

    await expect(result.current.get('channels')).rejects.toMatchObject({
      message: 'Failed to fetch',
      reason: 'unknown',
      detail: 'Could not reach Slack. Try again.',
      status: 502,
    });
  });
});
