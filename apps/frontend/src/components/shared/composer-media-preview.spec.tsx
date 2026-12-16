import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

const { mockOpenModal, mockVideoOrImage } = vi.hoisted(() => ({
  mockOpenModal: vi.fn(),
  mockVideoOrImage: vi.fn(),
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: mockOpenModal }),
}));
vi.mock('@postmill-ai/react/helpers/use.media.directory', () => ({
  useMediaDirectory: () => ({ set: (path: string) => `/media${path}` }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/react/helpers/video.or.image', () => ({
  VideoOrImage: (props: {
    src: string;
    showControls?: boolean;
    suspendPlayback?: boolean;
  }) => {
    mockVideoOrImage(props);
    return (
      <div
        data-testid="inline-media"
        data-src={props.src}
        data-controls={props.showControls}
        data-suspended={props.suspendPlayback}
      >
        {props.showControls ? (
          <div data-testid="video-controls">
            <button type="button">Play</button>
          </div>
        ) : null}
      </div>
    );
  },
}));
vi.mock('@postmill-ai/frontend/components/files/file-preview-modal', () => ({
  FilePreviewModal: () => <div data-testid="file-preview-modal" />,
}));

import { ComposerMediaPreview } from './composer-media-preview';

beforeEach(() => {
  mockOpenModal.mockReset();
  mockVideoOrImage.mockClear();
});

afterEach(cleanup);

describe('ComposerMediaPreview', () => {
  it.each([
    { path: '/uploads/clip.mp4', type: 'video', name: 'clip.mp4' },
    { path: '/uploads/photo.png?version=2', type: 'image', name: 'photo.png' },
  ])(
    'opens a $type in the media-only modal without a raw-file link',
    ({ path, type, name }) => {
      const { container } = render(
        <ComposerMediaPreview media={{ id: 'file-1', path }} />,
      );

      expect(container.querySelector('a')).toBeNull();
      expect(screen.getByTestId('inline-media').getAttribute('data-src')).toBe(
        `/media${path}`,
      );
      expect(mockVideoOrImage).toHaveBeenCalledWith(
        expect.objectContaining({
          autoplay: true,
          showControls: true,
          src: `/media${path}`,
        }),
      );

      fireEvent.click(
        screen.getByRole('button', { name: 'Open media preview' }),
      );
      expect(mockOpenModal).toHaveBeenCalledTimes(1);
      const options = mockOpenModal.mock.calls[0][0];
      expect(options.ariaLabel).toBe('Media preview');
      expect(options.ariaLabel || options.title).toBeTruthy();
      expect(options.closeOnEscape).toBe(true);
      expect(options.closeOnClickOutside).toBe(true);
      expect(options.children.props.mediaOnly).toBe(true);
      expect(options.children.props.file).toMatchObject({
        id: 'file-1',
        name,
        originalName: name,
        path,
        type,
      });
    },
  );

  it('keeps a feed link that opens the in-app viewer instead of navigating away', () => {
    render(
      <ComposerMediaPreview
        media={{ id: 'file-1', path: '/uploads/photo.png' }}
        href="/media/uploads/photo.png"
        className="block w-full"
        style={{ aspectRatio: '0.8' }}
      />,
    );

    const media = screen.getByTestId('composer-media-preview');
    const link = screen.getByRole('link', { name: 'Open media preview' });
    expect(link.getAttribute('href')).toBe('/media/uploads/photo.png');
    expect(link.getAttribute('target')).toBeNull();
    expect(media.style.aspectRatio).toBe('0.8');
    expect(
      screen.queryByRole('button', { name: 'Open media preview' }),
    ).toBeNull();

    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    act(() => {
      link.dispatchEvent(click);
    });

    expect(click.defaultPrevented).toBe(true);
    expect(mockOpenModal).toHaveBeenCalledTimes(1);
    expect(mockOpenModal.mock.calls[0][0].children.props.mediaOnly).toBe(true);
  });

  it('keeps the video controls outside the feed link so bar clicks cannot navigate', () => {
    render(
      <ComposerMediaPreview
        media={{ id: 'file-1', path: '/uploads/clip.mp4' }}
        href="/media/uploads/clip.mp4"
      />,
    );

    const link = screen.getByRole('link', { name: 'Open media preview' });
    const controls = screen.getByTestId('video-controls');
    expect(link.contains(controls)).toBe(false);
    expect(controls.closest('a')).toBeNull();

    const barClick = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      controls.dispatchEvent(barClick);
    });

    expect(barClick.defaultPrevented).toBe(false);
    expect(mockOpenModal).not.toHaveBeenCalled();
  });

  it('suspends inline playback on every viewer open and resets on close', () => {
    render(
      <ComposerMediaPreview
        media={{ id: 'file-1', path: '/uploads/clip.mp4' }}
      />,
    );
    const inlineMedia = screen.getByTestId('inline-media');
    const openButton = screen.getByRole('button', {
      name: 'Open media preview',
    });
    expect(inlineMedia.getAttribute('data-suspended')).toBe('false');

    fireEvent.click(openButton);
    expect(inlineMedia.getAttribute('data-suspended')).toBe('true');
    const firstOptions = mockOpenModal.mock.calls[0][0];
    act(() => firstOptions.onClose());
    expect(inlineMedia.getAttribute('data-suspended')).toBe('false');

    fireEvent.click(openButton);
    expect(inlineMedia.getAttribute('data-suspended')).toBe('true');
    expect(mockOpenModal).toHaveBeenCalledTimes(2);
  });
});
