import { describe, expect, it } from 'vitest';
import { createDesignerStore, type VideoClip, type VideoOutput } from './designer.store';
import { findTransitionWindows, interpolateKeyframes } from './video-preview';
import {
  TEXT_ANIMATION_PRESETS,
  buildTextAnimationUpdate,
  matchTextAnimationPresets,
} from './text-animation-presets';

const setup = (patch: Partial<VideoClip> = {}) => {
  const store = createDesignerStore();
  store.getState().setMode('video');
  const output = store.getState().doc.outputs[0] as VideoOutput;
  const trackId = output.tracks[0].id;
  store.getState().addClip(0, trackId, { id: 'clip', startMs: 200, endMs: 2200, ...patch });
  store.getState().setSelectedClip({ outputIndex: 0, trackId, clipId: 'clip' });
  return { store, trackId };
};

const clips = (store: ReturnType<typeof setup>['store']) =>
  (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;

const originalClip = (store: ReturnType<typeof setup>['store']) => clips(store)[0];

const expectPropsClose = (
  actual: ReturnType<typeof interpolateKeyframes>,
  expected: ReturnType<typeof interpolateKeyframes>
) => {
  for (const key of Object.keys(expected) as (keyof typeof expected)[]) {
    expect(actual[key]).toBeCloseTo(expected[key], 6);
  }
};

describe('splitClip guards', () => {
  it.each([0, 200, 250, 2150, 2200, 5000])('does not split or write history outside the valid interior (%sms)', (atMs) => {
    const { store, trackId } = setup();
    const before = store.getState().doc;
    const history = store.getState().history.length;
    store.getState().splitClip(0, trackId, 'clip', atMs);
    expect(store.getState().doc).toBe(before);
    expect(store.getState().history).toHaveLength(history);
    expect(store.getState().selectedClip?.clipId).toBe('clip');
  });

  it('selects the right half after a valid split', () => {
    const { store, trackId } = setup();
    store.getState().splitClip(0, trackId, 'clip', 1000);
    const output = store.getState().doc.outputs[0] as VideoOutput;
    expect(output.tracks[0].clips.map((clip) => [clip.startMs, clip.endMs])).toEqual([
      [200, 1000], [1000, 2200],
    ]);
    expect(store.getState().selectedClip?.clipId).toBe(output.tracks[0].clips[1].id);
    expect(store.getState().selectedClips).toEqual([
      { trackId, clipId: output.tracks[0].clips[1].id },
    ]);
  });

  it('applies constant speed when advancing the second half source window', () => {
    const { store, trackId } = setup({
      startMs: 0, endMs: 4000, trimInMs: 250, speed: 2,
    });
    store.getState().splitClip(0, trackId, 'clip', 1500);

    const [first, second] = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;
    expect(first.trimInMs).toBe(250);
    expect(second.trimInMs).toBe(3250);
  });

  it('mirrors trim ownership when splitting a reversed constant-speed clip', () => {
    const { store, trackId } = setup({
      startMs: 0, endMs: 4000, trimInMs: 250, speed: 2, reverse: true,
    });
    store.getState().splitClip(0, trackId, 'clip', 1500);

    const [first, second] = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;
    expect(first.trimInMs).toBe(5250);
    expect(second.trimInMs).toBe(250);
  });
});

describe('splitClip freeze tail', () => {
  const setupFrozen = () => {
    const store = createDesignerStore();
    store.getState().setMode('video');
    const output = store.getState().doc.outputs[0] as VideoOutput;
    const trackId = output.tracks[0].id;
    store.getState().addClip(0, trackId, {
      id: 'clip', startMs: 0, endMs: 4000, freezeAtMs: 2000,
    } as never);
    return { store, trackId };
  };
  const clipsOf = (store: ReturnType<typeof createDesignerStore>) =>
    (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;
  const effectiveEnd = (clip: { endMs: number; freezeAtMs?: number }) =>
    clip.endMs + (clip.freezeAtMs || 0);

  it('keeps the single authored hold on the second half', () => {
    const { store, trackId } = setupFrozen();
    store.getState().splitClip(0, trackId, 'clip', 2000);

    const [first, second] = clipsOf(store);
    expect(first.freezeAtMs).toBeUndefined();
    expect(second.freezeAtMs).toBe(2000);
    // The original content and its one hold are preserved end to end.
    expect([first.startMs, effectiveEnd(first), second.startMs, effectiveEnd(second)])
      .toEqual([0, 2000, 2000, 6000]);
    // No effective-interval overlap between the halves.
    expect(effectiveEnd(first)).toBeLessThanOrEqual(second.startMs);
  });

  it('does not duplicate the hold when the second half is split again', () => {
    const { store, trackId } = setupFrozen();
    store.getState().splitClip(0, trackId, 'clip', 2000);
    const right = clipsOf(store)[1];
    store.getState().splitClip(0, trackId, right.id, 3000);

    const [first, second, third] = clipsOf(store);
    expect(first.freezeAtMs).toBeUndefined();
    expect(second.freezeAtMs).toBeUndefined();
    expect(third.freezeAtMs).toBe(2000);
    expect(effectiveEnd(second)).toBeLessThanOrEqual(third.startMs);
    expect(effectiveEnd(third)).toBe(6000);
  });

  it('leaves a clip without a freeze tail unchanged', () => {
    const { store, trackId } = setup();
    store.getState().splitClip(0, trackId, 'clip', 1000);
    expect(clipsOf(store).map((clip) => clip.freezeAtMs)).toEqual([undefined, undefined]);
  });
});

describe('splitClip animation', () => {
  it('keeps each fade and transition on the half that owns that edge of the clip', () => {
    const { store, trackId } = setup();
    store.getState().updateClip(0, trackId, 'clip', {
      fadeInMs: 300,
      fadeOutMs: 400,
      transitionIn: { type: 'fade', durationMs: 300 },
      transitionOut: { type: 'fade', durationMs: 400 },
    });
    store.getState().splitClip(0, trackId, 'clip', 1000);
    const track = (store.getState().doc.outputs[0] as VideoOutput).tracks[0];
    const [first, second] = track.clips;

    // A copy on both halves would dip out and back in at the cut.
    expect(first.fadeInMs).toBe(300);
    expect(first.fadeOutMs).toBeUndefined();
    expect(second.fadeOutMs).toBe(400);
    expect(second.fadeInMs).toBeUndefined();

    // A copy on both halves would form a fresh transition window at the cut.
    expect(first.transitionIn).toEqual({ type: 'fade', durationMs: 300 });
    expect(first.transitionOut).toBeUndefined();
    expect(second.transitionOut).toEqual({ type: 'fade', durationMs: 400 });
    expect(second.transitionIn).toBeUndefined();
    expect(findTransitionWindows(track)).toEqual([]);
  });

  it('evaluates each half like the unsplit clip for manual keyframes', () => {
    const { store, trackId } = setup();
    store.getState().updateClip(0, trackId, 'clip', {
      keyframes: [
        { tMs: 0, props: { opacity: 0 } },
        { tMs: 500, props: { opacity: 1 } },
        { tMs: 1200, props: { opacity: 0.5 } },
        { tMs: 1800, props: { opacity: 1 } },
      ],
    });
    const original = originalClip(store);
    store.getState().splitClip(0, trackId, 'clip', 1000); // 800ms into the clip
    const [first, second] = clips(store);

    // The first half's boundary frame carries the interpolated value at the
    // cut (1 + (0.5 - 1) * 300 / 700), so the segment spanning the cut keeps
    // its shape instead of jumping to its nearest frame.
    expect(first.keyframes?.map((frame) => frame.tMs)).toEqual([0, 500, 800]);
    expect(first.keyframes?.[2].props.opacity).toBeCloseTo(11 / 14, 6);
    expect(second.keyframes?.map((frame) => frame.tMs)).toEqual([0, 400, 1000]);

    for (let ms = 0; ms <= 800; ms += 50) {
      expectPropsClose(interpolateKeyframes(first, ms), interpolateKeyframes(original, ms));
    }
    for (let ms = 800; ms <= 2000; ms += 50) {
      expectPropsClose(
        interpolateKeyframes(second, ms - 800),
        interpolateKeyframes(original, ms)
      );
    }
  });

  it('continues a straddled entrance without replaying it on the second half', () => {
    const { store, trackId } = setup();
    store.getState().updateClip(0, trackId, 'clip', {
      keyframes: [
        { tMs: 0, props: { opacity: 0 }, animationPreset: { name: 'Fade In', category: 'entrance' } },
        { tMs: 400, props: { opacity: 1 }, animationPreset: { name: 'Fade In', category: 'entrance' } },
      ],
    });
    const original = originalClip(store);
    store.getState().splitClip(0, trackId, 'clip', 400); // 200ms into the clip
    const [first, second] = clips(store);

    expect(first.keyframes?.map((frame) => [frame.tMs, frame.props.opacity])).toEqual([
      [0, 0], [200, 0.5],
    ]);
    // The second half resumes at the value the first half ended on instead of
    // restarting the entrance from 0.
    expect(second.keyframes?.[0].tMs).toBe(0);
    expect(second.keyframes?.[0].props.opacity).toBeCloseTo(0.5, 6);

    for (let ms = 0; ms <= 200; ms += 50) {
      expectPropsClose(interpolateKeyframes(first, ms), interpolateKeyframes(original, ms));
    }
    for (let ms = 200; ms <= 2000; ms += 50) {
      expectPropsClose(
        interpolateKeyframes(second, ms - 200),
        interpolateKeyframes(original, ms)
      );
    }
  });

  it('drops an entrance that finished before the cut from the second half', () => {
    const { store, trackId } = setup();
    store.getState().updateClip(0, trackId, 'clip', {
      keyframes: [
        { tMs: 0, props: { opacity: 0 }, animationPreset: { name: 'Pop', category: 'entrance' } },
        { tMs: 400, props: { opacity: 1 }, animationPreset: { name: 'Pop', category: 'entrance' } },
      ],
    });
    store.getState().splitClip(0, trackId, 'clip', 1400); // 1200ms into the clip
    const [, second] = clips(store);

    // The entrance stays on the first half only. The half still carries the
    // clip's keyframes array, now empty, so the document keeps its shape.
    expect(second.keyframes).toEqual([]);
  });

  it('continues a straddled exit on the second half', () => {
    const { store, trackId } = setup();
    store.getState().updateClip(0, trackId, 'clip', {
      keyframes: [
        { tMs: 1600, props: { opacity: 1 }, animationPreset: { name: 'Fade Out', category: 'exit' } },
        { tMs: 2000, props: { opacity: 0 }, animationPreset: { name: 'Fade Out', category: 'exit' } },
      ],
    });
    const original = originalClip(store);
    store.getState().splitClip(0, trackId, 'clip', 2000); // 1800ms into the clip
    const [first, second] = clips(store);

    for (let ms = 0; ms <= 1800; ms += 50) {
      expectPropsClose(interpolateKeyframes(first, ms), interpolateKeyframes(original, ms));
    }
    for (let ms = 1800; ms <= 2000; ms += 50) {
      expectPropsClose(
        interpolateKeyframes(second, ms - 1800),
        interpolateKeyframes(original, ms)
      );
    }
  });

  it('keeps a looping emphasis preset looping at its original phase on both halves', () => {
    const { store, trackId } = setup();
    store.getState().updateClip(0, trackId, 'clip', {
      keyframes: [
        { tMs: 0, props: { width: 1, height: 1 }, ease: 'easeInOut', animationPreset: { name: 'Pulse', category: 'emphasis', loop: true } },
        { tMs: 300, props: { width: 1.08, height: 1.08 }, ease: 'easeInOut', animationPreset: { name: 'Pulse', category: 'emphasis', loop: true } },
        { tMs: 600, props: { width: 1, height: 1 }, ease: 'easeInOut', animationPreset: { name: 'Pulse', category: 'emphasis', loop: true } },
      ],
    });
    const original = originalClip(store);
    store.getState().splitClip(0, trackId, 'clip', 1650); // 1450ms into the clip
    const [first, second] = clips(store);

    expect(first.keyframes).toHaveLength(3);
    // The cycle is keyed off its own frames, not the clip's position. The
    // second half resumes 250ms into the 600ms cycle instead of restarting it.
    expect(interpolateKeyframes(second, 0).width).toBeCloseTo(1.075555, 5);
    expect(interpolateKeyframes(second, 150).width).toBeCloseTo(1.062222, 5);
    expect(interpolateKeyframes(second, 150).width).not.toBeCloseTo(
      interpolateKeyframes(second, 0).width,
      3
    );

    for (let ms = 0; ms <= 1450; ms += 50) {
      expectPropsClose(interpolateKeyframes(first, ms), interpolateKeyframes(original, ms));
    }
    for (let ms = 1450; ms <= 2000; ms += 50) {
      expectPropsClose(
        interpolateKeyframes(second, ms - 1450),
        interpolateKeyframes(original, ms)
      );
    }
  });

  it('keeps the presets recognisable on the half that owns them after a split', () => {
    const { store, trackId } = setup();
    const pop = TEXT_ANIMATION_PRESETS.find((preset) => preset.name === 'Pop')!;
    const fadeOut = TEXT_ANIMATION_PRESETS.find((preset) => preset.name === 'Fade Out')!;
    const clip = originalClip(store);
    const withEntrance = { ...clip, ...buildTextAnimationUpdate(pop, clip) };
    const withExit = {
      ...withEntrance,
      ...buildTextAnimationUpdate(fadeOut, withEntrance),
    };
    store.getState().updateClip(0, trackId, 'clip', { keyframes: withExit.keyframes });
    expect(matchTextAnimationPresets(originalClip(store))).toEqual({
      entrance: 'Pop',
      exit: 'Fade Out',
    });

    store.getState().splitClip(0, trackId, 'clip', 1200); // 1000ms into the clip
    const [first, second] = clips(store);

    // A boundary frame on a group that finished before the cut used to make
    // the inspector stop recognising the preset.
    expect(matchTextAnimationPresets(first)).toEqual({ entrance: 'Pop' });
    expect(matchTextAnimationPresets(second)).toEqual({ exit: 'Fade Out' });
  });

  it('leaves clips without fades, transitions or keyframes unchanged by the split', () => {
    const { store, trackId } = setup();
    store.getState().splitClip(0, trackId, 'clip', 1000);
    const [first, second] = clips(store);
    expect(first.fadeInMs).toBeUndefined();
    expect(first.fadeOutMs).toBeUndefined();
    expect(first.transitionIn).toBeUndefined();
    expect(first.transitionOut).toBeUndefined();
    expect(first.keyframes).toBeUndefined();
    expect(second.fadeInMs).toBeUndefined();
    expect(second.fadeOutMs).toBeUndefined();
    expect(second.transitionIn).toBeUndefined();
    expect(second.transitionOut).toBeUndefined();
    expect(second.keyframes).toBeUndefined();
  });

  it('keeps an empty keyframes array on both halves', () => {
    const { store, trackId } = setup();
    store.getState().updateClip(0, trackId, 'clip', { keyframes: [] });
    expect(originalClip(store).keyframes).toEqual([]);
    store.getState().splitClip(0, trackId, 'clip', 1000);
    const [first, second] = clips(store);

    // The split must keep the clip's stored shape: dropping the empty array
    // changed a document that a save/reload round-trip has to reproduce.
    expect(first.keyframes).toEqual([]);
    expect(second.keyframes).toEqual([]);
  });
});

describe('splitClip animation', () => {
  const splitAt = (atMs: number) => {
    const { store, trackId } = setup();
    store.getState().splitClip(0, trackId, 'clip', atMs);
    const [first, second] = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;
    return { first, second };
  };

  it('keeps each fade on the half that owns that edge of the clip', () => {
    const { store, trackId } = setup();
    store.getState().updateClip(0, trackId, 'clip', { fadeInMs: 300, fadeOutMs: 400 });
    store.getState().splitClip(0, trackId, 'clip', 1000);
    const [first, second] = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;

    // A copy on both halves would dip out and back in at the cut.
    expect(first.fadeInMs).toBe(300);
    expect(first.fadeOutMs).toBeUndefined();
    expect(second.fadeOutMs).toBe(400);
    expect(second.fadeInMs).toBeUndefined();
  });

  it('keeps only the keyframes inside each half and rebases the second half', () => {
    const { store, trackId } = setup();
    store.getState().updateClip(0, trackId, 'clip', {
      keyframes: [
        { tMs: 0, props: { opacity: 0 } },
        { tMs: 500, props: { opacity: 1 } },
        { tMs: 1200, props: { opacity: 0.5 } },
        { tMs: 1800, props: { opacity: 1 } },
      ],
    });
    store.getState().splitClip(0, trackId, 'clip', 1000); // 800ms into the clip
    const [first, second] = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;

    expect(first.keyframes?.map((frame) => frame.tMs)).toEqual([0, 500, 800]);
    expect(first.keyframes?.[2].props.opacity).toBeCloseTo(11 / 14, 6);
    expect(second.keyframes?.map((frame) => frame.tMs)).toEqual([0, 400, 1000]);
    expect(second.keyframes?.[0].props.opacity).toBeCloseTo(11 / 14, 6);
  });

  it('does not replay an entrance preset on the second half', () => {
    const { store, trackId } = setup();
    store.getState().updateClip(0, trackId, 'clip', {
      keyframes: [
        { tMs: 0, props: { opacity: 0 }, animationPreset: { name: 'Pop', category: 'entrance' } },
        { tMs: 600, props: { opacity: 1 }, animationPreset: { name: 'Pop', category: 'entrance' } },
      ],
    });
    store.getState().splitClip(0, trackId, 'clip', 400); // 200ms into the clip
    const [first, second] = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;

    expect(first.keyframes?.map((frame) => [frame.tMs, frame.props.opacity])).toEqual([
      [0, 0], [200, 1 / 3],
    ]);
    expect(second.keyframes?.map((frame) => frame.tMs)).toEqual([0, 400]);
    expect(second.keyframes?.[0].props.opacity).toBeCloseTo(1 / 3, 6);
    expect(interpolateKeyframes(second, 400).opacity).toBeCloseTo(1, 6);
  });

  it('leaves clips without fades or keyframes unchanged by the split', () => {
    const { first, second } = splitAt(1000);
    expect(first.fadeInMs).toBeUndefined();
    expect(first.fadeOutMs).toBeUndefined();
    expect(first.keyframes).toBeUndefined();
    expect(second.fadeInMs).toBeUndefined();
    expect(second.fadeOutMs).toBeUndefined();
    expect(second.keyframes).toBeUndefined();
  });
});
