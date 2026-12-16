import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FormProvider, useForm } from 'react-hook-form';
import { IntegrationContext } from '@postmill-ai/frontend/components/launches/helpers/use.integration';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';
import { ThreadFinisher } from './thread.finisher';

vi.mock('@postmill-ai/frontend/components/layout/set.timezone', async () => {
  const dayjs = (await import('dayjs')).default;
  return { newDayjs: () => dayjs() };
});

vi.mock('@postmill-ai/frontend/components/composer/editor', () => ({
  Editor: (props: any) => (
    <div
      data-testid="finisher-editor"
      data-value={props.value}
      data-disable-media={String(props.disableMedia)}
      aria-label={props.ariaLabel}
    />
  ),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: any, params?: any) => {
    const options = params || (typeof fallback === 'object' ? fallback : {});
    const template =
      typeof fallback === 'string'
        ? fallback
        : key === 'that_a_wrap'
          ? 'X thread ending for @{{username}} with RT the tweet below'
          : key;
    return template.replace('{{username}}', options.username || '');
  },
}));

const FormWrapper: React.FC<{
  children: React.ReactNode;
  values?: Record<string, unknown>;
}> = ({ children, values = {} }) => {
  const form = useForm({ values });
  return <FormProvider {...form}>{children}</FormProvider>;
};

const renderFinisher = (
  identifier: 'threads' | 'x',
  values?: Record<string, unknown>
) => {
  useLaunchStore.getState().setDummy(true);
  return render(
    <IntegrationContext.Provider
      value={
        {
          integration: {
            identifier,
            display: 'tester',
          },
        } as any
      }
    >
      <FormWrapper values={values}>
        <ThreadFinisher />
      </FormWrapper>
    </IntegrationContext.Provider>
  );
};

describe('ThreadFinisher', () => {
  afterEach(() => {
    cleanup();
    useLaunchStore.getState().reset();
  });

  it('labels the editor and uses platform-neutral copy on Threads', async () => {
    renderFinisher('threads');

    expect(screen.getByText('Thread finisher content')).toBeTruthy();
    expect(
      screen.getByText(
        'Automatically add a closing post to the end of your thread.'
      )
    ).toBeTruthy();
    const editor = screen.getByTestId('finisher-editor');
    expect(editor.getAttribute('aria-label')).toBe('Thread finisher content');
    expect(editor.getAttribute('data-disable-media')).toBe('true');
    await waitFor(() =>
      expect(editor.getAttribute('data-value')).toContain('Follow me @tester')
    );
    expect(editor.getAttribute('data-value')).toContain(
      'Share this thread with your audience'
    );
    expect(editor.getAttribute('data-value')).not.toMatch(/RT|tweet/);
  });

  it('retains the X-specific default', async () => {
    renderFinisher('x');

    await waitFor(() =>
      expect(
        screen.getByTestId('finisher-editor').getAttribute('data-value')
      ).toContain('RT the tweet below')
    );
  });

  it('does not replace a saved finisher with the default', () => {
    renderFinisher('threads', {
      active_thread_finisher: true,
      thread_finisher: 'Saved closing post',
    });

    expect(screen.getByTestId('finisher-editor').getAttribute('data-value')).toBe(
      'Saved closing post'
    );
  });

  it('points at Files so media saved from the text-only editor stays discoverable', () => {
    renderFinisher('threads');

    expect(
      screen.getByText(/Thread finishers publish text only/)
    ).toBeTruthy();
    expect(
      screen.getByRole('link', { name: 'Open Files' }).getAttribute('href')
    ).toBe('/files');
  });
});
