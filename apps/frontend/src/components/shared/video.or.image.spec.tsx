import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { VideoOrImage } from '@postmill-ai/react/helpers/video.or.image';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
});

describe('VideoOrImage', () => {
  it('keeps the original video behavior when controls are not requested', () => {
    const { container } = render(
      <VideoOrImage src="/uploads/clip.mp4" autoplay />,
    );
    const video = container.querySelector('video');

    expect(container.firstElementChild?.tagName).toBe('VIDEO');
    expect(video?.autoplay).toBe(true);
    expect(video?.muted).toBe(true);
    expect(video?.loop).toBe(true);
    expect(screen.queryByRole('button', { name: 'Play' })).toBeNull();
    expect(screen.queryByRole('slider', { name: 'Video progress' })).toBeNull();
  });

  it('plays, pauses, mutes and unmutes through the opt-in controls', () => {
    const { container } = render(
      <VideoOrImage src="/uploads/clip.mp4" autoplay showControls />,
    );
    const video = container.querySelector('video') as HTMLVideoElement;

    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
    fireEvent.play(video);
    Object.defineProperty(video, 'paused', {
      configurable: true,
      value: false,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledTimes(1);
    fireEvent.pause(video);

    expect(video.muted).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Unmute' }));
    expect(video.muted).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Mute' }));
    expect(video.muted).toBe(true);
  });

  it('shows progress from media events and seeks with the range control', () => {
    const { container } = render(
      <VideoOrImage src="/uploads/clip.mp4" autoplay showControls />,
    );
    const video = container.querySelector('video') as HTMLVideoElement;
    Object.defineProperty(video, 'duration', { configurable: true, value: 12 });
    video.currentTime = 3;
    fireEvent.loadedMetadata(video);

    const progress = screen.getByRole('slider', {
      name: 'Video progress',
    }) as HTMLInputElement;
    expect(progress.value).toBe('3');
    expect(progress.max).toBe('12');

    fireEvent.change(progress, { target: { value: '7.5' } });
    expect(video.currentTime).toBe(7.5);
    expect(progress.value).toBe('7.5');

    video.currentTime = 9;
    fireEvent.timeUpdate(video);
    expect(progress.value).toBe('9');
  });

  it('does not bubble control clicks to the media viewer trigger', () => {
    const onParentClick = vi.fn();
    render(
      <div role="button" tabIndex={0} onClick={onParentClick} onKeyDown={() => {}}>
        <VideoOrImage src="/uploads/clip.mp4" autoplay showControls />
      </div>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    fireEvent.click(screen.getByRole('button', { name: 'Unmute' }));
    fireEvent.click(screen.getByRole('slider', { name: 'Video progress' }));
    expect(onParentClick).not.toHaveBeenCalled();
  });

  it('pauses for a viewer without changing mute state or resuming on close', () => {
    const { container, rerender } = render(
      <VideoOrImage
        src="/uploads/clip.mp4"
        autoplay
        showControls
        suspendPlayback={false}
      />,
    );
    const video = container.querySelector('video') as HTMLVideoElement;
    fireEvent.click(screen.getByRole('button', { name: 'Unmute' }));
    video.currentTime = 4;

    rerender(
      <VideoOrImage
        src="/uploads/clip.mp4"
        autoplay
        showControls
        suspendPlayback
      />,
    );
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledTimes(1);
    expect(video.muted).toBe(false);
    expect(video.currentTime).toBe(4);

    rerender(
      <VideoOrImage
        src="/uploads/clip.mp4"
        autoplay
        showControls
        suspendPlayback={false}
      />,
    );
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
    expect(video.muted).toBe(false);
    expect(video.currentTime).toBe(4);
  });

  it('keeps a stable play state when playback is rejected', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockRejectedValue(
      new Error('Blocked'),
    );
    render(<VideoOrImage src="/uploads/clip.mp4" autoplay showControls />);

    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy(),
    );
  });
});
