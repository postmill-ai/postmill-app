import { describe, expect, it } from 'vitest';
import type { VideoOutput } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.schema';
import { MAX_VIDEO_DURATION_MS } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.limits';
import { textRevealProgress } from '@postmill-ai/nestjs-libraries/media/designer-doc/text-reveal';
import { canSplitClipAt, splitClipAnimation, splitClipTransitions } from './timeline-split';

const output = (locked = false): VideoOutput => ({
  id: 'out',
  formatId: 'square',
  name: 'Square',
  width: 100,
  height: 100,
  fps: 30,
  durationMs: 2000,
  tracks: [{
    id: 'track',
    type: 'video',
    locked,
    clips: [{ id: 'clip', startMs: 200, endMs: 1200 }],
  }],
});

describe('canSplitClipAt', () => {
  it.each([200, 201, 299, 1101, 1199, 1200, 0, 1500])('rejects an invalid cut at %sms', (atMs) => {
    expect(canSplitClipAt(output(), 'track', 'clip', atMs)).toBe(false);
  });

  it.each([300, 500, 1100])('accepts an interior cut with two viable sides at %sms', (atMs) => {
    expect(canSplitClipAt(output(), 'track', 'clip', atMs)).toBe(true);
  });

  it('rejects a missing selection or a locked track', () => {
    expect(canSplitClipAt(output(), 'track', 'missing', 500)).toBe(false);
    expect(canSplitClipAt(output(true), 'track', 'clip', 500)).toBe(false);
    expect(canSplitClipAt(undefined, 'track', 'clip', 500)).toBe(false);
  });
});

describe('splitClipAnimation timed text', () => {
  it('keeps a re-split continuation reveal offset within the schema limit', () => {
    const clip = {
      id: 'clip',
      startMs: 0,
      endMs: MAX_VIDEO_DURATION_MS,
      textReveal: { mode: 'chars' as const, durationMs: 2000, offsetMs: 800 },
    };
    const { second } = splitClipAnimation(clip, MAX_VIDEO_DURATION_MS - 100);

    expect(second.textReveal!.offsetMs!).toBeLessThanOrEqual(MAX_VIDEO_DURATION_MS);
    // Progress is 1 past the window, so clamping does not change playback.
    expect(textRevealProgress(second.textReveal!, 0, 100)).toBe(1);
  });
});

describe('splitClipAnimation beats', () => {
  it('partitions clip-local beats at the cut and rebases the second half', () => {
    const clip = {
      id: 'clip',
      startMs: 1000,
      endMs: 3000,
      beats: [0, 250, 500, 1000, 1750],
    };

    const { first, second } = splitClipAnimation(clip, 500);

    expect(first.beats).toEqual([0, 250]);
    // A beat exactly on the cut belongs to the half where audio resumes.
    expect(second.beats).toEqual([0, 500, 1250]);
  });

  it('leaves clips without a beat grid without one', () => {
    const { first, second } = splitClipAnimation({ id: 'clip', startMs: 0, endMs: 1000 }, 500);

    expect(first.beats).toBeUndefined();
    expect(second.beats).toBeUndefined();
  });
});

describe('splitClipTransitions', () => {
  const clip = {
    startMs: 1000,
    endMs: 3000,
    transitionIn: { type: 'fade' as const, durationMs: 400 },
    transitionOut: { type: 'wipe' as const, durationMs: 300, direction: 'left' as const },
  };

  it('keeps the incoming edge on the first half and the outgoing edge on the second', () => {
    expect(splitClipTransitions(clip, 2000)).toEqual({
      first: { transitionIn: clip.transitionIn },
      second: { transitionOut: clip.transitionOut },
    });
  });

  it('leaves both internal edges absent when the clip has a single external transition', () => {
    expect(splitClipTransitions({ startMs: 0, endMs: 1000, transitionOut: clip.transitionOut }, 500))
      .toEqual({ first: {}, second: { transitionOut: clip.transitionOut } });
    expect(splitClipTransitions({ startMs: 0, endMs: 1000, transitionIn: clip.transitionIn }, 500))
      .toEqual({ first: { transitionIn: clip.transitionIn }, second: {} });
    expect(splitClipTransitions({ startMs: 0, endMs: 1000 }, 500)).toEqual({ first: {}, second: {} });
  });

  it('clamps a preserved transition to the half that keeps it', () => {
    expect(splitClipTransitions(clip, 1300)).toEqual({
      first: { transitionIn: { type: 'fade', durationMs: 300 } },
      second: { transitionOut: clip.transitionOut },
    });
    expect(splitClipTransitions(clip, 2900)).toEqual({
      first: { transitionIn: clip.transitionIn },
      second: { transitionOut: { type: 'wipe', durationMs: 100, direction: 'left' } },
    });
  });

  it('keeps a zero-duration cut on its external edge', () => {
    const cut = { type: 'cut' as const, durationMs: 0 };
    expect(splitClipTransitions({ startMs: 0, endMs: 1000, transitionIn: cut }, 500))
      .toEqual({ first: { transitionIn: cut }, second: {} });
  });
});
