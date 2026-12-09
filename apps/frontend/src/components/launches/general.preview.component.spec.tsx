import React from 'react';
import dayjs from 'dayjs';
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IntegrationContext } from './helpers/use.integration';
import { newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';
import { GeneralPreviewComponent } from './general.preview.component';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/react/helpers/use.media.directory', () => ({
  useMediaDirectory: () => ({ set: (path: string) => path }),
}));

const integration = (id: string) =>
  ({
    id,
    identifier: 'facebook',
    editor: 'normal',
    name: `Channel ${id}`,
    display: '@channel',
    picture: '/picture.jpg',
  }) as any;

const preview = (integrationId: string) => (
  <IntegrationContext.Provider
    value={{
      date: newDayjs(),
      integration: integration(integrationId),
      allIntegrations: [integration(integrationId)],
      value: [
        {
          id: 'post-1',
          content:
            '<p><strong>Bold</strong> <span data-text-style="script">Script</span> <em><u>Both</u></em></p>',
          image: [],
        },
      ],
    }}
  >
    <GeneralPreviewComponent maximumCharacters={10000} />
  </IntegrationContext.Provider>
);

describe('GeneralPreviewComponent text styles', () => {
  beforeEach(() => {
    useLaunchStore.getState().reset();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    useLaunchStore.getState().reset();
  });

  it('keeps styled text visible after 60 seconds and an integration change', () => {
    vi.useFakeTimers();
    const view = render(preview('one'));
    const expectStyles = () => {
      const content = document.querySelector('.preview')?.textContent || '';
      expect(content).toContain('𝗕𝗼𝗹𝗱');
      expect(content).toContain('𝒮𝒸𝓇𝒾𝓅𝓉');
      expect(content).toContain('𝘉̲𝘰̲𝘵̲𝘩̲');
    };

    expectStyles();
    vi.advanceTimersByTime(60_000);
    expectStyles();

    view.rerender(preview('two'));
    expectStyles();
  });
});

describe('GeneralPreviewComponent caption wrapping', () => {
  afterEach(() => {
    cleanup();
    useLaunchStore.getState().reset();
  });

  it('renders the full caption with wrapping classes and preserved line breaks', () => {
    const longCaption = 'Long caption text '.repeat(20).trim();
    const longUrl = `https://example.com/${'path/'.repeat(40)}segment`;
    const content = `<p>${longCaption}</p><p>First line\n\n${longUrl}</p>`;

    const { container } = render(
      <IntegrationContext.Provider
        value={{
          date: dayjs(),
          integration: undefined,
          allIntegrations: [],
          value: [{ id: 'caption', content }],
        }}
      >
        <GeneralPreviewComponent />
      </IntegrationContext.Provider>
    );

    const preview = container.querySelector('.preview');
    expect(preview).not.toBeNull();
    expect(Array.from(preview?.classList ?? [])).toEqual(
      expect.arrayContaining(['text-wrap', 'whitespace-pre-wrap', 'break-words'])
    );
    expect(preview?.classList.contains('whitespace-pre')).toBe(false);
    expect(preview?.parentElement?.classList.contains('min-w-0')).toBe(true);
    expect(preview?.textContent).toContain(longCaption);
    expect(preview?.textContent).toContain(`First line\n\n${longUrl}`);
  });
});
