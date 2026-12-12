import React from 'react';
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  attachTo: vi.fn(),
  detach: vi.fn(),
  getFeedback: vi.fn(),
  setTheme: vi.fn(),
  getClient: vi.fn(),
  clientOn: vi.fn(),
  removeClientListener: vi.fn(),
  setUser: vi.fn(),
  setMode: vi.fn(),
}));

const state = vi.hoisted(() => ({
  sentryDsn: 'https://public@sentry.example/1',
  mode: 'light',
  user: {
    email: 'joanna@example.com',
    profile: { name: 'Joanna', lastName: 'Guzman' },
  } as any,
}));

vi.mock('@sentry/nextjs', () => ({
  getFeedback: mocks.getFeedback,
  getClient: mocks.getClient,
  setUser: mocks.setUser,
}));

vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({ sentryDsn: state.sentryDsn }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => state.user,
}));

vi.mock('react-use-cookie', () => ({
  default: () => [state.mode, mocks.setMode],
}));

import { AttachToFeedbackIcon } from './sentry.feedback.component';

describe('AttachToFeedbackIcon', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.sentryDsn = 'https://public@sentry.example/1';
    state.mode = 'light';
    state.user = {
      email: 'joanna@example.com',
      profile: { name: 'Joanna', lastName: 'Guzman' },
    };
    mocks.getFeedback.mockReturnValue({
      attachTo: mocks.attachTo,
      setTheme: mocks.setTheme,
    });
    mocks.attachTo.mockReturnValue(mocks.detach);
    mocks.getClient.mockReturnValue({ on: mocks.clientOn });
    mocks.clientOn.mockReturnValue(mocks.removeClientListener);
  });

  it('renders nothing without a Sentry DSN', () => {
    state.sentryDsn = '';
    const { container } = render(<AttachToFeedbackIcon />);

    expect(container.firstChild).toBeNull();
    expect(mocks.getFeedback).not.toHaveBeenCalled();
    expect(mocks.attachTo).not.toHaveBeenCalled();
  });

  it('renders a labelled help trigger with the shared tooltip', () => {
    render(<AttachToFeedbackIcon />);

    const button = screen.getByRole('button', {
      name: 'Help & report a problem',
    });
    expect(button.getAttribute('data-tooltip-id')).toBe('tooltip');
    expect(button.getAttribute('data-tooltip-content')).toBe(
      'Help & report a problem'
    );
    expect(button.querySelector('svg circle')).not.toBeNull();
  });

  it('passes translated labels and the Postmill light theme to Sentry', () => {
    render(<AttachToFeedbackIcon />);

    const button = screen.getByRole('button', {
      name: 'Help & report a problem',
    });
    expect(mocks.setTheme).toHaveBeenCalledWith('light');
    expect(mocks.attachTo).toHaveBeenCalledWith(
      button,
      expect.objectContaining({
        showBranding: false,
        showName: false,
        showEmail: false,
        colorScheme: 'light',
        formTitle: 'Report a problem',
        messageLabel: 'What happened?',
        submitButtonLabel: 'Send report',
        cancelButtonLabel: 'Cancel',
        themeLight: expect.objectContaining({
          background: '#ffffff',
          foreground: '#0e0e0e',
          accentBackground: '#2b5cd3',
          accentForeground: '#ffffff',
        }),
      })
    );
  });

  it('uses the Postmill dark theme when the app is in dark mode', () => {
    state.mode = 'dark';
    render(<AttachToFeedbackIcon />);

    expect(mocks.setTheme).toHaveBeenCalledWith('dark');
    expect(mocks.attachTo).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        colorScheme: 'dark',
        themeDark: expect.objectContaining({
          background: '#1a1919',
          foreground: '#ffffff',
          accentBackground: '#2b5cd3',
          accentForeground: '#ffffff',
        }),
      })
    );
  });

  it('adds identity only to the feedback event at submission time', () => {
    render(<AttachToFeedbackIcon />);

    expect(mocks.clientOn).not.toHaveBeenCalled();
    const options = mocks.attachTo.mock.calls[0][1];
    options.onFormOpen();
    expect(mocks.clientOn).toHaveBeenCalledWith(
      'beforeSendFeedback',
      expect.any(Function)
    );
    expect(mocks.setUser).not.toHaveBeenCalled();

    const onBeforeSendFeedback = mocks.clientOn.mock.calls[0][1];
    const event = {
      contexts: { feedback: { message: 'The calendar did not save.' } },
    };
    onBeforeSendFeedback(event);

    expect(event.contexts.feedback).toEqual({
      message: 'The calendar did not save.',
      name: 'Joanna Guzman',
      contact_email: 'joanna@example.com',
    });
    expect(mocks.setUser).not.toHaveBeenCalled();
    options.onFormSubmitted();
    expect(mocks.removeClientListener).toHaveBeenCalledOnce();
  });

  it('cleans up the trigger and feedback listener on unmount', () => {
    const { unmount } = render(<AttachToFeedbackIcon />);
    mocks.attachTo.mock.calls[0][1].onFormOpen();
    unmount();

    expect(mocks.detach).toHaveBeenCalledOnce();
    expect(mocks.removeClientListener).toHaveBeenCalledOnce();
  });
});
