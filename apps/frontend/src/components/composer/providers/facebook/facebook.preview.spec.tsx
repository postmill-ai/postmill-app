import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { IntegrationContext } from '@postmill-ai/frontend/components/launches/helpers/use.integration';
import { ComposerMedia } from '@postmill-ai/frontend/components/composer/media';
import { FacebookPreview } from './facebook.preview';

vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: (state: { current: string }) => unknown) =>
    selector({ current: 'global' }),
}));

vi.mock('@postmill-ai/react/helpers/use.media.directory', () => ({
  useMediaDirectory: () => ({ set: (path: string) => `/media${path}` }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () =>
    (
      _key: string,
      fallback: string,
      params?: Record<string, string>
    ) => fallback.replace('{{channel}}', params?.channel || ''),
}));

vi.mock('@postmill-ai/frontend/components/shared/safe-content', () => ({
  SafeContent: ({ content }: { content: string }) => <div>{content}</div>,
}));

const integration = {
  id: 'facebook-1',
  identifier: 'facebook',
  name: 'Facebook channel',
  picture: null,
} as any;

const renderPreview = (images: ComposerMedia[]) =>
  render(
    <IntegrationContext.Provider
      value={{
        date: null as any,
        integration,
        allIntegrations: [integration],
        value: [{ content: 'Preview', image: images }],
      }}
    >
      <FacebookPreview />
    </IntegrationContext.Provider>
  );

const setNaturalDimensions = (
  image: HTMLElement,
  width: number,
  height: number
) => {
  Object.defineProperties(image, {
    naturalWidth: { configurable: true, value: width },
    naturalHeight: { configurable: true, value: height },
  });
};

describe('FacebookPreview feed media', () => {
  it('keeps a 1200x630 landscape image at its natural ratio', () => {
    renderPreview([
      { id: 'landscape', path: '/landscape.jpg', width: 1200, height: 630 },
    ]);

    const media = screen.getByTestId('composer-media-preview');
    expect(Number(media.style.aspectRatio)).toBeCloseTo(1200 / 630, 5);
    expect(media.className).not.toContain('h-[280px]');
    expect(
      screen.queryByText(/will crop this image to 4:5/)
    ).toBeNull();
  });

  it('shows a 1080x1350 image at 4:5 without a crop note', () => {
    renderPreview([
      { id: 'portrait', path: '/portrait.jpg', width: 1080, height: 1350 },
    ]);

    expect(
      screen.getByTestId('composer-media-preview').style.aspectRatio
    ).toBe('0.8');
    expect(
      screen.queryByText(/will crop this image to 4:5/)
    ).toBeNull();
  });

  it('clamps a 1080x1920 image to 4:5 and shows the crop note', () => {
    renderPreview([
      { id: 'story', path: '/story.jpg', width: 1080, height: 1920 },
    ]);

    expect(
      screen.getByTestId('composer-media-preview').style.aspectRatio
    ).toBe('0.8');
    expect(
      screen.getByText('Facebook will crop this image to 4:5')
    ).toBeTruthy();
  });

  it('loads dimensions for legacy media without stored dimensions', () => {
    renderPreview([{ id: 'legacy', path: '/legacy.jpg' }]);

    const media = screen.getByTestId('composer-media-preview');
    const image = screen.getByAltText('Media preview');
    expect(media.style.aspectRatio).toBe('1.91');

    setNaturalDimensions(image, 1080, 1920);
    fireEvent.load(image);

    expect(media.style.aspectRatio).toBe('0.8');
    expect(
      screen.getByText('Facebook will crop this image to 4:5')
    ).toBeTruthy();
  });

  it('renders repeated media without duplicate React keys', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const image = {
      id: 'repeated',
      path: '/repeated.jpg',
      width: 1080,
      height: 1350,
    };
    renderPreview([image, image]);

    expect(screen.getAllByRole('link')).toHaveLength(2);
    expect(
      error.mock.calls.flat().some((value) => String(value).includes('same key'))
    ).toBe(false);
    error.mockRestore();
  });

  it('uses a ratio-aware grid for multiple portrait images', () => {
    renderPreview([
      { id: 'one', path: '/one.jpg', width: 1080, height: 1350 },
      { id: 'two', path: '/two.jpg', width: 1080, height: 1350 },
    ]);

    const mediaLinks = screen.getAllByRole('link');
    const mediaItems = screen.getAllByTestId('composer-media-preview');
    expect(mediaLinks).toHaveLength(2);
    expect(mediaItems).toHaveLength(2);
    expect(mediaItems[0].style.aspectRatio).toBe('0.8');
    expect(mediaItems[1].style.aspectRatio).toBe('0.8');
    expect(mediaItems[0].parentElement?.className).toContain('grid-cols-2');
    expect(mediaItems[0].parentElement?.className).not.toContain('h-[280px]');
  });
});
