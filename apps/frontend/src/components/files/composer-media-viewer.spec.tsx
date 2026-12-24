import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ComposerMediaItem } from './composer-media';

vi.mock('@postmill-ai/react/helpers/use.media.directory', () => ({
  useMediaDirectory: () => ({ set: (path: string) => path }),
}));
vi.mock('@postmill-ai/react/helpers/video.frame', () => ({
  VideoFrame: () => <div data-testid="video-frame" />,
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () =>
    (
      _key: string,
      fallback: string,
      params?: Record<string, string | number>
    ) =>
      fallback.replace(/\{\{(\w+)\}\}/g, (match, key) =>
        String(params?.[key] ?? match)
      ),
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: vi.fn() }),
}));
vi.mock('@postmill-ai/frontend/components/media-tools/use-media-picker', () => ({
  useMediaPicker: () => ({ open: vi.fn(), element: null as null }),
}));
vi.mock('@postmill-ai/frontend/components/launches/helpers/media.settings.component', () => ({
  MediaComponentInner: (): null => null,
}));

import { ComposerMediaViewer } from './composer-media-viewer';

const renderViewer = (mediaPath: string) => {
  const items: ComposerMediaItem[] = [
    { id: 'first', path: '/uploads/first.png' },
    { id: 'media', path: `/uploads/${mediaPath}` },
    { id: 'third', path: '/uploads/third.png' },
  ];

  return render(
    <ComposerMediaViewer
      items={items}
      initialIndex={1}
      onChange={vi.fn()}
      onRemove={vi.fn()}
      onOpenDesigner={vi.fn()}
      close={vi.fn()}
    />
  );
};

afterEach(cleanup);

describe('ComposerMediaViewer keyboard navigation', () => {
  it.each([
    ['video', 'clip.mp4', 'ArrowLeft'],
    ['video', 'clip.mp4', 'ArrowRight'],
    ['audio', 'track.mp3', 'ArrowLeft'],
    ['audio', 'track.mp3', 'ArrowRight'],
  ])('preserves native %s controls for %s with %s', (_type, path, key) => {
    const { container } = renderViewer(path);
    const media = container.querySelector(_type)!;

    const notPrevented = fireEvent.keyDown(media, { key });

    expect(notPrevented).toBe(true);
    expect(container.querySelector(_type)).toBe(media);
    expect(screen.getByText(path)).toBeTruthy();
  });

  it('continues to navigate the carousel from non-media controls', () => {
    renderViewer('clip.mp4');
    const thumbnail = screen.getByRole('button', {
      name: 'View media 2',
    });

    const notPrevented = fireEvent.keyDown(thumbnail, { key: 'ArrowRight' });

    expect(notPrevented).toBe(false);
    expect(screen.getByRole('img', { name: 'third.png' })).toBeTruthy();
  });

  it('keeps arrow-key navigation working after a boundary button unmounts', () => {
    renderViewer('clip.png');
    expect(screen.getByText('Photo 2 of 3')).toBeTruthy();

    const next = screen.getByRole('button', { name: 'Next photo' });
    next.focus();
    fireEvent.click(next);

    expect(screen.getByText('Photo 3 of 3')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Next photo' })).toBeNull();
    expect(document.activeElement).toBe(document.body);

    const notPrevented = fireEvent.keyDown(document.body, { key: 'ArrowLeft' });

    expect(notPrevented).toBe(false);
    expect(screen.getByText('Photo 2 of 3')).toBeTruthy();
  });
});
