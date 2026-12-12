import React, { FC } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LinkedinPreview } from './linkedin/linkedin.preview';
import { TiktokPreview } from './tiktok/tiktok.preview';
import { PinterestPreview } from './pinterest/pinterest.preview';
import { YoutubePreview } from './youtube/youtube.preview';

const mocks = vi.hoisted(() => ({
  value: [] as any[],
  integration: {
    id: 'channel-1',
    identifier: 'linkedin',
    name: 'QA channel',
    picture: null,
  },
}));

vi.mock('@postmill-ai/frontend/components/launches/helpers/use.integration', () => ({
  useIntegration: () => ({ value: mocks.value, integration: mocks.integration }),
}));
vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: (state: any) => unknown) => selector({ current: 'global' }),
}));
vi.mock('@postmill-ai/react/helpers/use.media.directory', () => ({
  useMediaDirectory: () => ({ set: (path: string) => path }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

const cases = [
  ['LinkedIn', LinkedinPreview, 1080, 1350],
  ['TikTok', TiktokPreview, 1080, 1920],
  ['Pinterest', PinterestPreview, 1000, 1500],
  ['YouTube', YoutubePreview, 1280, 720],
] as const;

const setMedia = (designFormat?: { width: number; height: number }) => {
  mocks.value = [{
    id: 'value-1',
    content: '<p>Shared caption</p>',
    image: [{
      id: 'file-1',
      path: '/media.png',
      ...(designFormat ? {
        designFormat: {
          ...designFormat,
          designId: 'design-1',
          sourceFileId: 'file-1',
          outputId: 'output-1',
          formatId: 'format-1',
          name: 'Format',
          manual: false,
        },
      } : {}),
    }],
  }];
};

const renderPreview = (Component: FC<{ maximumCharacters?: number }>, matched: boolean, width: number, height: number) => {
  setMedia(matched ? { width, height } : undefined);
  render(<Component maximumCharacters={1000} />);
  return screen.getByRole('img', { name: 'Media preview' });
};

const aspectContainer = (image: HTMLElement) =>
  image.closest('[style*="aspect-ratio"]') as HTMLElement | null;

describe('provider previews with Designer format metadata', () => {
  beforeEach(() => {
    mocks.integration.identifier = 'linkedin';
  });

  afterEach(() => {
    cleanup();
    mocks.value = [];
  });

  it.each(cases)('%s contains matched media at the format ratio', (_name, Component, width, height) => {
    const image = renderPreview(Component, true, width, height);

    expect(image.className).toContain('object-contain');
    expect(image.className).not.toContain('object-cover');
    expect(aspectContainer(image)?.style.aspectRatio).toBe(`${width}/${height}`);
  });

  it.each(cases)('%s preserves plain media rendering', (_name, Component, width, height) => {
    const image = renderPreview(Component, false, width, height);

    expect(image.className).toContain('object-cover');
    expect(image.className).not.toContain('object-contain');
    expect(aspectContainer(image)?.style.aspectRatio).not.toBe(`${width}/${height}`);
  });
});
