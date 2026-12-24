import 'reflect-metadata';
import React from 'react';
import dayjs from 'dayjs';
import { newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IntegrationContext } from '@postmill-ai/frontend/components/launches/helpers/use.integration';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';
import { GeneralPreviewComponent } from './general.preview.component';

const fetchMock = vi.fn();
let brandsResponse: unknown = [];
let filesResponse: unknown = { results: [] };

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ orgId: 'org-1' }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/react/helpers/use.media.directory', () => ({
  useMediaDirectory: () => ({ set: (path: string) => path }),
}));

vi.mock('@postmill-ai/react/helpers/safe.image', () => ({
  default: ({ src, alt }: { src: string; alt: string }) => (
    <span data-testid="platform-icon" data-src={src} aria-label={alt} />
  ),
}));

vi.mock('@postmill-ai/frontend/components/shared/safe-content', () => ({
  SafeContent: ({
    content,
    className,
  }: {
    content: string;
    className?: string;
  }) => (
    <div
      data-testid="preview-content"
      className={className}
      dangerouslySetInnerHTML={{ __html: content }}
    />
  ),
}));

vi.mock('@postmill-ai/react/helpers/video.or.image', () => ({
  VideoOrImage: (): null => null,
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

const channel = {
  id: 'channel-1',
  identifier: 'x',
  name: 'Channel One',
  display: '@channelone',
  picture: '/channel-one.png',
} as any;

const secondChannel = {
  ...channel,
  id: 'channel-2',
  name: 'Channel Two',
  display: '@channeltwo',
  picture: '/channel-two.png',
};

const brand = {
  id: 'brand-1',
  name: 'Postmill AI',
  enabled: true,
  isDefault: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  logoFileIds: ['icon-file', 'main-file'],
  logoRoles: [{ fileId: 'main-file', role: 'main' }],
};

const renderPreview = (integration = channel) =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <IntegrationContext.Provider
        value={{
          date: dayjs(),
          integration,
          allIntegrations: [integration],
          value: [
            { id: 'post', content: 'Post body', image: [] },
            { id: 'comment', content: 'Comment body', image: [] },
          ],
        }}
      >
        <GeneralPreviewComponent maximumCharacters={100000} />
      </IntegrationContext.Provider>
    </SWRConfig>,
  );

const selectChannel = (integration = channel) => {
  useLaunchStore.getState().addOrRemoveSelectedIntegration(integration, {});
};

const renderContent = (content: string, maximumCharacters = 10000) =>
  render(
    <IntegrationContext.Provider
      value={{
        date: dayjs(),
        integration: channel,
        allIntegrations: [channel],
        value: [{ id: 'post-1', content, image: [] }],
      }}
    >
      <GeneralPreviewComponent maximumCharacters={maximumCharacters} />
    </IntegrationContext.Provider>,
  );

const mention = (id: string, label: string) =>
  `<span data-mention-id="${id}">${label}</span>`;

const expectCleanGlobalIdentity = (container: HTMLElement) => {
  expect(container.textContent).not.toContain('Global Edit');
  expect(container.textContent).not.toContain('@username');
  expect(screen.queryByTestId('icon-verified')).toBeNull();
};

describe('GeneralPreviewComponent identity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useLaunchStore.getState().reset();
    brandsResponse = [];
    filesResponse = { results: [] };
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/brands') {
        return { ok: true, json: async () => brandsResponse };
      }
      if (url.startsWith('/files/by-ids')) {
        return { ok: true, json: async () => filesResponse };
      }
      throw new Error(`Unexpected request: ${url}`);
    });
  });

  afterEach(() => {
    cleanup();
    useLaunchStore.getState().reset();
  });

  it('uses the selected brand and main logo on the post and comment rows', async () => {
    brandsResponse = [brand];
    filesResponse = {
      results: [
        { id: 'icon-file', path: '/icon-logo.png' },
        { id: 'main-file', path: '/main-logo.png' },
      ],
    };
    useLaunchStore.getState().setBrandId(brand.id);
    selectChannel();

    const { container } = renderPreview();

    expect(await screen.findAllByText('Postmill AI')).toHaveLength(2);
    await waitFor(() => {
      const avatars = screen.getAllByRole('img', { name: 'Postmill AI' });
      expect(avatars).toHaveLength(2);
      for (const avatar of avatars) {
        expect(avatar.getAttribute('src')).toBe('/main-logo.png');
      }
    });
    expect(fetchMock).toHaveBeenCalledWith('/files/by-ids?ids=main-file');
    expect(screen.queryByText('Channel One')).toBeNull();
    expectCleanGlobalIdentity(container);
  });

  it('keeps the brand name with a neutral avatar when it has no logo', async () => {
    brandsResponse = [{ ...brand, logoFileIds: [], logoRoles: [] }];
    useLaunchStore.getState().setBrandId(brand.id);

    const { container } = renderPreview();

    expect(await screen.findAllByText('Postmill AI')).toHaveLength(2);
    const avatars = screen.getAllByRole('img', { name: 'Postmill AI' });
    expect(avatars).toHaveLength(2);
    for (const avatar of avatars) {
      expect(avatar.getAttribute('src')).toBe('/no-picture.jpg');
    }
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining('/files/by-ids'),
    );
    expectCleanGlobalIdentity(container);
  });

  it('falls back to the first selected channel when no brand is selected', async () => {
    selectChannel();
    selectChannel(secondChannel);

    const { container } = renderPreview(secondChannel);

    expect(await screen.findAllByText('Channel One')).toHaveLength(2);
    const avatars = screen.getAllByRole('img', { name: 'Channel One' });
    expect(avatars).toHaveLength(2);
    for (const avatar of avatars) {
      expect(avatar.getAttribute('src')).toBe('/channel-one.png');
    }
    expect(screen.queryByText('Channel Two')).toBeNull();
    expectCleanGlobalIdentity(container);
  });

  it('uses a neutral placeholder instead of an unselected available channel', async () => {
    const { container } = renderPreview();

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/brands'));
    expect(screen.queryByText('Channel One')).toBeNull();
    const avatars = container.querySelectorAll('img');
    expect(avatars).toHaveLength(2);
    for (const avatar of avatars) {
      expect(avatar.getAttribute('src')).toBe('/no-picture.jpg');
      expect(avatar.getAttribute('alt')).toBe('');
    }
    expectCleanGlobalIdentity(container);
  });

  it('preserves the focused channel identity and chrome without loading brands', async () => {
    useLaunchStore.getState().setCurrent(channel.id);

    const { container } = renderPreview();

    expect(await screen.findAllByText('Channel One')).toHaveLength(2);
    expect(screen.getAllByText('@channelone')).toHaveLength(2);
    expect(screen.getAllByTestId('icon-verified')).toHaveLength(2);
    expect(screen.getAllByTestId('platform-icon')).toHaveLength(2);
    const avatars = screen.getAllByRole('img', { name: 'Channel One' });
    expect(avatars).toHaveLength(2);
    for (const avatar of avatars) {
      expect(avatar.getAttribute('src')).toBe('/channel-one.png');
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('Global Edit');
  });

  it('does not invent a username for a focused channel without a display value', async () => {
    useLaunchStore.getState().setCurrent(channel.id);

    const { container } = renderPreview({ ...channel, display: '' });

    expect(await screen.findAllByText('Channel One')).toHaveLength(2);
    expect(container.textContent).not.toContain('@username');
    expect(container.textContent).not.toContain('@channelone');
  });
});

describe('GeneralPreviewComponent header wrapping', () => {
  afterEach(() => {
    cleanup();
    useLaunchStore.getState().reset();
  });

  it('lets a long account header wrap without trapping its height at one line', () => {
    useLaunchStore.getState().reset();
    useLaunchStore.getState().setCurrent(channel.id);
    const accountName = 'Sunny Bakery Community and Neighborhood Café';

    const { container } = renderPreview({
      ...channel,
      name: accountName,
      display: '@sunny-bakery.example',
    });

    const name = screen.getAllByText(accountName)[0];
    const header = name.parentElement!;
    expect(header.classList.contains('flex-wrap')).toBe(true);
    expect(name.classList.contains('min-h-[22px]')).toBe(true);
    expect(name.classList.contains('h-[22px]')).toBe(false);
    expect(name.classList.contains('wrap-break-word')).toBe(true);

    const badge = screen.getAllByTestId('icon-verified')[0].parentElement!;
    expect(badge.classList.contains('shrink-0')).toBe(true);
    const handle = screen.getAllByText('@sunny-bakery.example')[0];
    expect(handle.classList.contains('min-w-0')).toBe(true);
    expect(handle.classList.contains('wrap-break-word')).toBe(true);

    const preview = container.querySelector('.preview')!;
    expect(
      header.compareDocumentPosition(preview) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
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
    expect(preview?.textContent).not.toContain('<span');
    expect(preview?.textContent).not.toContain('<mark');
  });
});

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

  it('keeps the text before a styled mention', () => {
    render(
      <IntegrationContext.Provider
        value={{
          date: newDayjs(),
          integration: integration('one'),
          allIntegrations: [integration('one')],
          value: [
            {
              id: 'post-1',
              content:
                '<p><span data-text-style="script">Hello </span><span data-mention-id="u-1">@user</span> and welcome</p>',
              image: [],
            },
          ],
        }}
      >
        <GeneralPreviewComponent maximumCharacters={10000} />
      </IntegrationContext.Provider>
    );

    const content = document.querySelector('.preview')?.textContent || '';
    expect(content).toContain('ℋℯ𝓁𝓁ℴ');
    expect(content).toContain('@user');
    expect(content).toContain('and welcome');
  });

  it('shows Script and Small caps as plain text on Markdown channels', () => {
    render(
      <IntegrationContext.Provider
        value={{
          date: newDayjs(),
          integration: { ...integration('one'), editor: 'markdown' },
          allIntegrations: [{ ...integration('one'), editor: 'markdown' }],
          value: [
            {
              id: 'post-1',
              content:
                '<p><span data-text-style="script">Script</span> <span data-text-style="small-caps">Small</span> <strong>Bold</strong></p>',
              image: [],
            },
          ],
        }}
      >
        <GeneralPreviewComponent maximumCharacters={10000} />
      </IntegrationContext.Provider>
    );

    const content = document.querySelector('.preview')?.textContent || '';
    expect(content).toContain('Script Small');
    expect(content).toContain('𝗕𝗼𝗹𝗱');
    expect(content).not.toContain('𝒮𝒸𝓇𝒾𝓅𝓉');
    expect(content).not.toContain('Sᴍᴀʟʟ');
  });
});

describe('GeneralPreviewComponent mentions', () => {
  afterEach(() => {
    cleanup();
    useLaunchStore.getState().reset();
  });

  it('renders every mention in a post that mentions two people', () => {
    const { container } = renderContent(
      `<p>Hi ${mention('1', '@One')} and ${mention('2', '@Two')} bye</p>`,
    );

    expect(screen.getByText('@One')).toBeTruthy();
    expect(screen.getByText('@Two')).toBeTruthy();
    expect(container.textContent).toContain('@One and @Two');
    expect(container.textContent).not.toContain('[[[');
    expect(container.textContent).not.toContain(']]]');
  });

  it('renders every mention that falls in the cropped tail', () => {
    const { container } = renderContent(
      `<p>Hello ${mention('1', '@One')} and ${mention('2', '@Two')}</p>`,
      6,
    );

    expect(screen.getByText('@One')).toBeTruthy();
    expect(screen.getByText('@Two')).toBeTruthy();
    expect(container.textContent).not.toContain('[[[');
    expect(container.textContent).not.toContain(']]]');
  });

  it('keeps a mention intact when the crop boundary falls inside it', () => {
    const { container } = renderContent(`<p>Hi ${mention('1', '@One')}</p>`, 6);

    expect(screen.getByText('@One')).toBeTruthy();
    expect(container.textContent).not.toContain('[[[');
    expect(container.textContent).not.toContain(']]]');
  });
});
