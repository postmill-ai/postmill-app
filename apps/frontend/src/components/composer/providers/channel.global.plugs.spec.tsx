import React, { useEffect } from 'react';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModalManager, useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { ChannelGlobalPlugs } from './channel.global.plugs';

const mocks = vi.hoisted(() => ({
  aiActive: false,
  copilotTextarea: vi.fn(() => <div data-testid="copilot-textarea" />),
  fetch: vi.fn(),
}));

vi.mock('@copilotkit/react-textarea', () => ({
  CopilotTextarea: mocks.copilotTextarea,
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));

vi.mock('@postmill-ai/frontend/components/layout/use-ai-active', () => ({
  useAiActive: () => mocks.aiActive,
}));

vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ hasPermission: () => true }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string) => fallback || key,
}));

vi.mock('swr', () => ({
  default: (key: string) => ({
    data:
      key === '/integrations/plug/list'
        ? {
            plugs: [
              {
                identifier: 'threads',
                name: 'Threads',
                plugs: [
                  {
                    title: 'Auto plug post',
                    description: 'Add a follow-up post',
                    methodName: 'autoPlugPost',
                    runEveryMilliseconds: 21600000,
                    fields: [
                      {
                        name: 'post',
                        type: 'richtext',
                        placeholder: 'Post to plug',
                        description: 'Message content to plug',
                        validation: '/^[\\s\\S]{3,}$/g',
                      },
                    ],
                  },
                ],
              },
            ],
          }
        : [] as never[],
    isLoading: false,
    mutate: vi.fn(),
  }),
}));

const CloseModalsOnUnmount = (): null => {
  const { closeAll } = useModals();
  useEffect(() => closeAll, [closeAll]);
  return null;
};

describe('ChannelGlobalPlugs editor', () => {
  beforeEach(() => {
    mocks.aiActive = false;
    mocks.fetch.mockReset();
    mocks.fetch.mockResolvedValue({ ok: true });
  });

  afterEach(() => {
    cleanup();
    mocks.copilotTextarea.mockClear();
    mocks.fetch.mockReset();
  });

  it('uses a normal editor without requiring a CopilotKit provider', async () => {
    render(
      <ModalManager>
        <CloseModalsOnUnmount />
        <ChannelGlobalPlugs
          integration={{ id: 'threads-1', identifier: 'threads', name: 'Threads' }}
        />
      </ModalManager>
    );

    fireEvent.click(screen.getByText('Auto plug post'));
    const field = await screen.findByPlaceholderText('Post to plug');

    expect(field.tagName).toBe('TEXTAREA');
    expect(mocks.copilotTextarea).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: 'Follow-up post' } });
    expect((field as HTMLTextAreaElement).value).toBe('Follow-up post');
  });

  it('names the plug switch after the plug and opens setup from the keyboard', async () => {
    render(
      <ModalManager>
        <CloseModalsOnUnmount />
        <ChannelGlobalPlugs
          integration={{ id: 'threads-1', identifier: 'threads', name: 'Threads' }}
        />
      </ModalManager>
    );

    const toggle = screen.getByRole('switch', { name: 'Auto plug post' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');

    fireEvent.keyDown(toggle, { key: ' ' });
    expect(await screen.findByPlaceholderText('Post to plug')).toBeTruthy();
  });

  it('keeps the Copilot editor when AI is active', async () => {
    mocks.aiActive = true;
    render(
      <ModalManager>
        <CloseModalsOnUnmount />
        <ChannelGlobalPlugs
          integration={{ id: 'threads-1', identifier: 'threads', name: 'Threads' }}
        />
      </ModalManager>
    );

    fireEvent.click(screen.getByText('Auto plug post'));

    expect(await screen.findByTestId('copilot-textarea')).toBeTruthy();
    expect(mocks.copilotTextarea).toHaveBeenCalled();
  });

  it('saves the validated plug message when AI is off', async () => {
    render(
      <ModalManager>
        <CloseModalsOnUnmount />
        <ChannelGlobalPlugs
          integration={{ id: 'threads-1', identifier: 'threads', name: 'Threads' }}
        />
      </ModalManager>
    );

    fireEvent.click(screen.getByText('Auto plug post'));
    const field = await screen.findByPlaceholderText('Post to plug');
    fireEvent.change(field, { target: { value: 'Follow-up post' } });
    fireEvent.click(screen.getByRole('button', { name: 'Activate' }));

    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(1));
    const [url, init] = mocks.fetch.mock.calls[0];
    expect(url).toBe('/integrations/threads-1/plugs');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      func: 'autoPlugPost',
      fields: [{ name: 'post', value: 'Follow-up post' }],
    });
  });

  it('does not save a message that fails the plug validation', async () => {
    render(
      <ModalManager>
        <CloseModalsOnUnmount />
        <ChannelGlobalPlugs
          integration={{ id: 'threads-1', identifier: 'threads', name: 'Threads' }}
        />
      </ModalManager>
    );

    fireEvent.click(screen.getByText('Auto plug post'));
    const field = await screen.findByPlaceholderText('Post to plug');
    fireEvent.change(field, { target: { value: 'ab' } });
    fireEvent.click(screen.getByRole('button', { name: 'Activate' }));

    expect(await screen.findByText('Invalid value')).toBeTruthy();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});
