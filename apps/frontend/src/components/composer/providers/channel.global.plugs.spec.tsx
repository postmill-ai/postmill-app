import React, { useEffect } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModalManager, useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { ChannelGlobalPlugs } from './channel.global.plugs';

const mocks = vi.hoisted(() => ({
  aiActive: false,
  copilotTextarea: vi.fn(() => <div data-testid="copilot-textarea" />),
}));

vi.mock('@copilotkit/react-textarea', () => ({
  CopilotTextarea: mocks.copilotTextarea,
}));

vi.mock('@postmill-ai/frontend/components/layout/use-ai-active', () => ({
  useAiActive: () => mocks.aiActive,
}));

vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ hasPermission: () => true }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string, params?: Record<string, any>) => {
    const escapeValue = params?.interpolation?.escapeValue !== false;
    return Object.entries(params || {})
      .filter(([name]) => name !== 'interpolation')
      .reduce(
        (text, [name, value]) =>
          text.replaceAll(
            `{{${name}}}`,
            escapeValue
              ? String(value).replaceAll('&', '&amp;').replaceAll("'", '&#39;').replaceAll('/', '&#x2F;')
              : String(value)
          ),
        fallback || key
      );
  },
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
                    title: "Rick's plug",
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
        : [],
    isLoading: false,
    mutate: vi.fn(),
  }),
}));

const CloseModalsOnUnmount = () => {
  const { closeAll } = useModals();
  useEffect(() => closeAll, [closeAll]);
  return null;
};

describe('ChannelGlobalPlugs editor', () => {
  beforeEach(() => {
    mocks.aiActive = false;
  });

  afterEach(() => {
    cleanup();
    mocks.copilotTextarea.mockClear();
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

    fireEvent.click(screen.getByText("Rick's plug"));
    const field = await screen.findByPlaceholderText('Post to plug');

    expect(await screen.findByText("Auto Plug: Rick's plug")).toBeTruthy();
    expect(field.tagName).toBe('TEXTAREA');
    expect(mocks.copilotTextarea).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: 'Follow-up post' } });
    expect((field as HTMLTextAreaElement).value).toBe('Follow-up post');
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

    fireEvent.click(screen.getByText("Rick's plug"));

    expect(await screen.findByTestId('copilot-textarea')).toBeTruthy();
    expect(mocks.copilotTextarea).toHaveBeenCalled();
  });
});
