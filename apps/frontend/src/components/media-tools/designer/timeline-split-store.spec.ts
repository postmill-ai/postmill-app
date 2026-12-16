import { describe, expect, it } from 'vitest';
import { applyTextReveal } from '@postmill-ai/nestjs-libraries/media/designer-doc/text-reveal';
import { captionWordStates } from '@postmill-ai/nestjs-libraries/media/designer-doc/caption-styles';
import { createDesignerStore, type VideoClip, type VideoOutput } from './designer.store';
import { reconcileCaptionWords } from './captions';
import { findTransitionWindows, interpolateKeyframes } from './video-preview';
import {
  TEXT_ANIMATION_PRESETS,
  buildTextAnimationUpdate,
  matchTextAnimationPresets,
} from './text-animation-presets';

const setup = (trackTypeOrPatch: 'video' | 'text' | 'caption' | Partial<VideoClip> = 'video') => {
  const trackType = typeof trackTypeOrPatch === 'string' ? trackTypeOrPatch : 'video';
  const patch = typeof trackTypeOrPatch === 'object' ? trackTypeOrPatch : {};
  const store = createDesignerStore();
  store.getState().setMode('video');
  if (trackType !== 'video') store.getState().addTrack(0, trackType);
  const output = store.getState().doc.outputs[0] as VideoOutput;
  const trackId = output.tracks.find((track) => track.type === trackType)!.id;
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
    expect(second.keyframes?.[0].props.opacity).toBeCloseTo(11 / 14, 6);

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
});

describe('splitClip timed text', () => {
  it('continues a text reveal from the cut instead of restarting it', () => {
    const { store, trackId } = setup('text');
    const text = '0123456789';
    const textReveal = { mode: 'chars' as const, durationMs: 1600 };
    store.getState().updateClip(0, trackId, 'clip', { text, textReveal });
    store.getState().splitClip(0, trackId, 'clip', 1000); // 800ms into the clip
    const [first, second] = (store.getState().doc.outputs[0] as VideoOutput).tracks
      .find((track) => track.id === trackId)!.clips;

    expect(first.textReveal).toEqual(textReveal);
    expect(second.textReveal).toEqual({ ...textReveal, offsetMs: 800 });
    expect(applyTextReveal(text, second.textReveal, 0, 1200)).toBe(
      applyTextReveal(text, textReveal, 800, 2000)
    );
    expect(applyTextReveal(text, second.textReveal, 400, 1200)).toBe(
      applyTextReveal(text, textReveal, 1200, 2000)
    );
  });

  it('preserves an implicit whole-clip reveal window on both halves', () => {
    const { store, trackId } = setup('text');
    const text = '0123456789';
    const textReveal = { mode: 'chars' as const };
    store.getState().updateClip(0, trackId, 'clip', { text, textReveal });
    store.getState().splitClip(0, trackId, 'clip', 1000); // 800ms into the clip
    const [first, second] = (store.getState().doc.outputs[0] as VideoOutput).tracks
      .find((track) => track.id === trackId)!.clips;

    expect(first.textReveal).toEqual({ ...textReveal, durationMs: 2000 });
    expect(second.textReveal).toEqual({ ...textReveal, durationMs: 2000, offsetMs: 800 });
    expect(applyTextReveal(text, first.textReveal, 400, 800)).toBe(
      applyTextReveal(text, textReveal, 400, 2000)
    );
    expect(applyTextReveal(text, second.textReveal, 400, 1200)).toBe(
      applyTextReveal(text, textReveal, 1200, 2000)
    );
  });

  it('keeps caption words identical on both halves and carries the elapsed time as a clip-local offset', () => {
    const { store, trackId } = setup('caption');
    const words = [
      { word: 'before', startMs: 0, endMs: 300 },
      { word: 'straddle', startMs: 600, endMs: 1000 },
      { word: 'after', startMs: 1200, endMs: 1500 },
    ];
    store.getState().updateClip(0, trackId, 'clip', { text: 'before straddle after', words });
    store.getState().splitClip(0, trackId, 'clip', 1000); // 800ms into the clip
    const [first, second] = (store.getState().doc.outputs[0] as VideoOutput).tracks
      .find((track) => track.id === trackId)!.clips;

    // A caption draws every word and only restyles the active one, so the
    // words must not be windowed/re-timed at the cut (that reflows the line).
    expect(first.words).toEqual(words);
    expect(second.words).toEqual(words);
    expect(first.wordsOffsetMs).toBeUndefined();
    expect(second.wordsOffsetMs).toBe(800);
  });

  it('plays the same caption states across a split as the unsplit clip', () => {
    const { store, trackId } = setup('caption');
    const style = { preset: 'karaoke' as const };
    const words = [
      { word: 'before', startMs: 0, endMs: 300 },
      { word: 'straddle', startMs: 600, endMs: 1000 },
      { word: 'after', startMs: 1200, endMs: 1500 },
    ];
    store.getState().updateClip(0, trackId, 'clip', { text: 'before straddle after', words, captionStyle: style });
    store.getState().splitClip(0, trackId, 'clip', 1000); // 800ms into the clip
    const [first, second] = (store.getState().doc.outputs[0] as VideoOutput).tracks
      .find((track) => track.id === trackId)!.clips;

    for (let ms = 0; ms <= 2000; ms += 50) {
      const expected = captionWordStates(words, ms, style);
      if (ms <= 800) {
        expect(captionWordStates(first.words!, ms + (first.wordsOffsetMs ?? 0), style)).toEqual(expected);
      }
      if (ms >= 800) {
        expect(
          captionWordStates(second.words!, ms - 800 + (second.wordsOffsetMs ?? 0), style)
        ).toEqual(expected);
      }
    }
  });

  it('honours the caption offset when an inline edit re-derives word timings', () => {
    const { store, trackId } = setup('caption');
    const words = [
      { word: 'before', startMs: 0, endMs: 300 },
      { word: 'straddle', startMs: 600, endMs: 1000 },
      { word: 'after', startMs: 1200, endMs: 1500 },
    ];
    store.getState().updateClip(0, trackId, 'clip', { text: 'before straddle after', words });
    store.getState().splitClip(0, trackId, 'clip', 1000); // 800ms into the clip
    const [, second] = (store.getState().doc.outputs[0] as VideoOutput).tracks
      .find((track) => track.id === trackId)!.clips;

    // Same word count: the words were reworded, not re-timed.
    expect(reconcileCaptionWords('before middle after', second)).toEqual([
      { word: 'before', startMs: 0, endMs: 300 },
      { word: 'middle', startMs: 600, endMs: 1000 },
      { word: 'after', startMs: 1200, endMs: 1500 },
    ]);

    // Committing an unchanged-text inline edit must not re-time the words.
    store.getState().updateClip(0, trackId, second.id, {
      text: second.text ?? 'before straddle after',
      words: reconcileCaptionWords(second.text ?? 'before straddle after', second),
    });
    expect(
      (store.getState().doc.outputs[0] as VideoOutput).tracks
        .find((track) => track.id === trackId)!.clips[1].words
    ).toEqual(words);

    // Different count: the slice spans the continuation's whole original-domain
    // window (offset 800 + its own 1200ms), not just the shortened clip.
    expect(reconcileCaptionWords('one two', second)).toEqual([
      { word: 'one', startMs: 0, endMs: 1000 },
      { word: 'two', startMs: 1000, endMs: 2000 },
    ]);
  });

  it('never pushes a continuation\'s re-timed words or offset onto a linked output', () => {
    const { store, trackId } = setup('caption');
    const words = [
      { word: 'before', startMs: 0, endMs: 300 },
      { word: 'straddle', startMs: 600, endMs: 1000 },
      { word: 'after', startMs: 1200, endMs: 1500 },
    ];
    store.getState().updateClip(0, trackId, 'clip', { text: 'before straddle after', words });
    expect(store.getState().duplicateOutput(0, { linkContent: true })).toBe(true);
    const variantClip = () =>
      (store.getState().doc.outputs[1] as VideoOutput).tracks.find((track) => track.type === 'caption')!
        .clips[0];

    store.getState().splitClip(0, trackId, 'clip', 1000); // 800ms into the clip
    expect(variantClip().words).toEqual(words);
    expect(variantClip().wordsOffsetMs).toBeUndefined();

    const second = (store.getState().doc.outputs[0] as VideoOutput).tracks
      .find((track) => track.id === trackId)!.clips[1];
    store.getState().updateClip(0, trackId, second.id, {
      text: 'before middle after',
      words: reconcileCaptionWords('before middle after', second),
    });

    // The rewording mirrors (shared content), but the timings never re-time.
    expect(variantClip().words).toEqual([
      { word: 'before', startMs: 0, endMs: 300 },
      { word: 'middle', startMs: 600, endMs: 1000 },
      { word: 'after', startMs: 1200, endMs: 1500 },
    ]);
    expect(variantClip().wordsOffsetMs).toBeUndefined();
  });
});

const setupTransitionSequence = () => {
  const store = createDesignerStore();
  store.getState().setMode('video');
  const trackId = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].id;
  store.getState().addClip(0, trackId, {
    id: 'a', startMs: 0, endMs: 1000, src: 'a.mp4',
    transitionOut: { type: 'dissolve', durationMs: 300 },
  } as never);
  store.getState().addClip(0, trackId, {
    id: 'b', startMs: 1000, endMs: 3000, src: 'b.mp4',
    transitionIn: { type: 'fade', durationMs: 300 },
    transitionOut: { type: 'wipe', durationMs: 400, direction: 'left' },
  } as never);
  store.getState().addClip(0, trackId, {
    id: 'c', startMs: 3000, endMs: 4000, src: 'c.mp4',
    transitionIn: { type: 'wipe', durationMs: 400, direction: 'left' },
  } as never);
  return { store, trackId };
};

describe('splitClip transitions', () => {
  it('leaves the internal boundary a plain cut and keeps the external transitions', () => {
    const { store, trackId } = setupTransitionSequence();

    store.getState().splitClip(0, trackId, 'b', 2000);

    const track = (store.getState().doc.outputs[0] as VideoOutput).tracks[0];
    expect(track.clips).toHaveLength(4);
    const [a, first, second, c] = track.clips;
    expect(first.endMs).toBe(2000);
    expect(second.startMs).toBe(2000);

    // The two original outer boundaries keep their transitions…
    expect(a.transitionOut).toEqual({ type: 'dissolve', durationMs: 300 });
    expect(first.transitionIn).toEqual({ type: 'fade', durationMs: 300 });
    expect(second.transitionOut).toEqual({ type: 'wipe', durationMs: 400, direction: 'left' });
    expect(c.transitionIn).toEqual({ type: 'wipe', durationMs: 400, direction: 'left' });

    // …and the new internal boundary carries neither edge, so it is a cut.
    expect(first.transitionOut).toBeUndefined();
    expect(second.transitionIn).toBeUndefined();

    // The pairing the preview and the export share sees only the two original
    // boundaries — no window between the halves.
    expect(findTransitionWindows(track)).toEqual([
      expect.objectContaining({ fromClip: a, toClip: first }),
      expect.objectContaining({ fromClip: second, toClip: c }),
    ]);
  });

  it('clamps a preserved transition to the shortened half', () => {
    const store = createDesignerStore();
    store.getState().setMode('video');
    const trackId = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].id;
    store.getState().addClip(0, trackId, {
      id: 'clip', startMs: 0, endMs: 2000, src: 'clip.mp4',
      transitionIn: { type: 'fade', durationMs: 1800 },
    } as never);

    store.getState().splitClip(0, trackId, 'clip', 300);

    const [first] = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;
    expect(first.transitionIn).toEqual({ type: 'fade', durationMs: 300 });
  });

  it('drops an internal transition but keeps an outgoing one on a clip that only has that edge', () => {
    const store = createDesignerStore();
    store.getState().setMode('video');
    const trackId = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].id;
    store.getState().addClip(0, trackId, {
      id: 'clip', startMs: 0, endMs: 2000, src: 'clip.mp4',
      transitionOut: { type: 'zoom', durationMs: 500 },
    } as never);

    store.getState().splitClip(0, trackId, 'clip', 1000);

    const [first, second] = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;
    expect(first.transitionOut).toBeUndefined();
    expect(first.transitionIn).toBeUndefined();
    expect(second.transitionIn).toBeUndefined();
    expect(second.transitionOut).toEqual({ type: 'zoom', durationMs: 500 });
  });
});
