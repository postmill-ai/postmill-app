import { describe, it, expect, vi, afterEach, beforeAll } from 'vitest';
import { composeClipsAtPlayhead, fadeGainAt, findTransitionWindows, sourceTimeForPlayhead, VideoPreviewEngine } from './video-preview';
import { sourceTimeForPlayhead as sharedSourceTimeForPlayhead } from '@postmill-ai/nestjs-libraries/media/designer-doc/speed-curve';
import { createDesignerStore } from './designer.store';
import type { VideoClip, VideoOutput, VideoTrack } from './designer.store';
import { planClipArrangement } from '@postmill-ai/nestjs-libraries/media/designer-doc/clip-arrangement';

beforeAll(() => {
  for (const method of ['pause', 'load']) {
    Object.defineProperty(HTMLMediaElement.prototype, method, {
      value: vi.fn(),
      configurable: true,
    });
  }
});

const clip = (over: Partial<VideoClip> = {}): VideoClip =>
  ({ id: 'c1', startMs: 0, endMs: 4000, src: 'a.mp4', ...over }) as VideoClip;

const voWith = (clips: VideoClip[]): VideoOutput =>
  ({
    id: 'o1',
    formatId: 'square',
    name: 'Out',
    width: 1080,
    height: 1080,
    fps: 30,
    durationMs: 10000,
    tracks: [{ id: 't1', type: 'video', clips }],
  }) as VideoOutput;

describe('composeClipsAtPlayhead half-open boundaries', () => {
  it('includes a clip at t=0 (its very first frame)', () => {
    const composed = composeClipsAtPlayhead(voWith([clip()]), 0);
    expect(composed.map((c) => c.clip.id)).toEqual(['c1']);
  });

  it('excludes the clip at exactly its endMs', () => {
    expect(composeClipsAtPlayhead(voWith([clip()]), 4000)).toHaveLength(0);
  });

  it('drops the clip one millisecond past its end', () => {
    expect(composeClipsAtPlayhead(voWith([clip()]), 4001)).toHaveLength(0);
  });

  it('keeps the freeze extension visible until its exclusive end', () => {
    const frozen = clip({ freezeAtMs: 2000 });
    expect(composeClipsAtPlayhead(voWith([frozen]), 4000)).toHaveLength(1);
    expect(composeClipsAtPlayhead(voWith([frozen]), 5999)).toHaveLength(1);
    expect(composeClipsAtPlayhead(voWith([frozen]), 6000)).toHaveLength(0);
  });

  it('resolves only the incoming clip at a hard cut', () => {
    const a = clip({ id: 'a', startMs: 0, endMs: 4000 });
    const b = clip({ id: 'b', startMs: 4000, endMs: 8000 });
    const composed = composeClipsAtPlayhead(voWith([a, b]), 4000);
    expect(composed.map((c) => c.clip.id)).toEqual(['b']);
  });

  it('holds a clip ending at the output duration on the final timestamp', () => {
    // Playback and End/`.` scrubbing stop exactly at durationMs; a clip that
    // ends with the timeline must stay visible there rather than blanking.
    const full = clip({ startMs: 0, endMs: 10000 });
    expect(composeClipsAtPlayhead(voWith([full]), 10000).map((c) => c.clip.id)).toEqual(['c1']);
  });

  it('does not hold a clip that ends before the output duration', () => {
    expect(composeClipsAtPlayhead(voWith([clip()]), 10000)).toHaveLength(0);
  });

  it('still draws both clips through a crossfade window', () => {
    const a = clip({ id: 'a', startMs: 0, endMs: 4000, transitionOut: { type: 'fade', durationMs: 500 } });
    const b = clip({ id: 'b', startMs: 4000, endMs: 8000, transitionIn: { type: 'fade', durationMs: 500 } });
    expect(composeClipsAtPlayhead(voWith([a, b]), 3800).map((c) => c.clip.id)).toEqual(['a', 'b']);
    expect(composeClipsAtPlayhead(voWith([a, b]), 4000).map((c) => c.clip.id)).toEqual(['a', 'b']);
  });
});

describe('composeClipsAtPlayhead arranged track order', () => {
  it('uses the arranged document order for same-time clips and shared-track residents', () => {
    const out = voWith([]) as VideoOutput;
    out.tracks = [
      {
        id: 'source', type: 'shape',
        clips: [
          clip({ id: 'selected', startMs: 0, endMs: 1000 }),
          clip({ id: 'resident', startMs: 2000, endMs: 3000 }),
        ],
      },
      {
        id: 'target', type: 'shape',
        clips: [clip({ id: 'target-clip', startMs: 0, endMs: 1000 })],
      },
    ];
    const planned = planClipArrangement(out, [
      { trackId: 'source', clipId: 'selected' },
    ], 'forward', () => 'arranged');
    expect(planned.status).toBe('ok');
    if (planned.status !== 'ok') return;
    out.tracks = planned.tracks;

    expect(composeClipsAtPlayhead(out, 0).map((item) => item.clip.id))
      .toEqual(['target-clip', 'selected']);
    expect(composeClipsAtPlayhead(out, 2500).map((item) => item.clip.id))
      .toEqual(['resident']);
  });
});

describe('sourceTimeForPlayhead at the boundaries', () => {
  it('maps t=0 to the trim-in (not null)', () => {
    expect(sourceTimeForPlayhead(clip({ trimInMs: 500 }), 0)).toBe(500);
  });

  it('maps the exact end to the end of the source window (the held last frame)', () => {
    expect(sourceTimeForPlayhead(clip(), 4000)).toBe(4000);
    expect(sourceTimeForPlayhead(clip({ trimInMs: 500 }), 4000)).toBe(4500);
  });

  it('returns null only strictly outside the clip', () => {
    expect(sourceTimeForPlayhead(clip(), 4001)).toBeNull();
  });
});

describe('findTransitionWindows with a custom duration', () => {
  const trackWith = (durationMs: number): VideoTrack =>
    ({
      id: 't1',
      type: 'video',
      clips: [
        clip({ id: 'a', startMs: 0, endMs: 4000, transitionOut: { type: 'fade', durationMs } }),
        clip({ id: 'b', startMs: 4000, endMs: 8000, transitionIn: { type: 'fade', durationMs } }),
      ],
    }) as VideoTrack;

  it('sizes the window from the transition durationMs, not a hardcoded 500ms', () => {
    const [w] = findTransitionWindows(trackWith(1200));
    expect(w.durationMs).toBe(1200);
    expect(w.startMs).toBe(4000 - 1200);
    expect(w.endMs).toBe(4000);
  });

  it('shrinks the window when the duration is shorter than the default', () => {
    const [w] = findTransitionWindows(trackWith(200));
    expect(w.startMs).toBe(3800);
  });

  it('keeps the min-of-both-sides rule when the two clips disagree', () => {
    const track = {
      id: 't1',
      type: 'video',
      clips: [
        clip({ id: 'a', startMs: 0, endMs: 4000, transitionOut: { type: 'fade', durationMs: 1500 } }),
        clip({ id: 'b', startMs: 4000, endMs: 8000, transitionIn: { type: 'fade', durationMs: 700 } }),
      ],
    } as VideoTrack;
    const [w] = findTransitionWindows(track);
    expect(w.durationMs).toBe(700);
  });
});

describe('VideoPreviewEngine — muted tracks and looping', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const videoStoreWithAudio = (muted: boolean) => {
    const store = createDesignerStore();
    store.getState().setMode('video');
    store.getState().addTrack(0, 'audio');
    const vo = store.getState().doc.outputs[0] as VideoOutput;
    const audioTrack = vo.tracks.find((t) => t.type === 'audio')!;
    store.getState().addClip(0, audioTrack.id, {
      id: 'a1',
      startMs: 0,
      endMs: 2000,
      src: 'https://example.com/a.mp3',
    } as VideoClip);
    if (muted) store.getState().setTrackMuted(0, audioTrack.id, true);
    return store;
  };

  it('a muted audio track never spins up a media element', () => {
    const store = videoStoreWithAudio(true);
    const engine = new VideoPreviewEngine(store);
    engine.seek(1000);
    expect((engine as any).audioElements.size).toBe(0);
    engine.destroy();
  });

  it('an audible track under the playhead does', () => {
    // jsdom's HTMLMediaElement.play is unimplemented — stub it so the engine's
    // `.play().catch()` chain doesn't explode on undefined.
    Object.defineProperty(HTMLMediaElement.prototype, 'play', {
      value: vi.fn().mockResolvedValue(undefined),
      configurable: true,
    });
    Object.defineProperty(HTMLMediaElement.prototype, 'pause', {
      value: vi.fn(),
      configurable: true,
    });
    const store = videoStoreWithAudio(false);
    const engine = new VideoPreviewEngine(store);
    engine.seek(1000);
    expect((engine as any).audioElements.size).toBe(1);
    engine.destroy();
  });

  it('does not re-play an ENDED audio element under the playhead (end-of-track stutter)', () => {
    // play() on an ended element restarts the track from 0 — while the playhead
    // sits at/past the clip end that replays the tail as a crackle. The engine
    // must skip play() while `ended` is set; a scrub back into the clip seeks
    // (clearing `ended`) before any legitimate resume.
    const play = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(HTMLMediaElement.prototype, 'play', {
      value: play,
      configurable: true,
    });
    Object.defineProperty(HTMLMediaElement.prototype, 'pause', {
      value: vi.fn(),
      configurable: true,
    });
    const store = videoStoreWithAudio(false);
    const engine = new VideoPreviewEngine(store);
    engine.seek(1000);
    const el = (engine as any).audioElements.get('a1') as HTMLAudioElement;
    expect(el).toBeTruthy();
    const callsAfterFirstSeek = play.mock.calls.length;

    // The track runs out under the playhead — no restart while `ended`.
    Object.defineProperty(el, 'ended', { value: true, configurable: true });
    Object.defineProperty(el, 'paused', { value: true, configurable: true });
    engine.seek(1000);
    expect(play.mock.calls.length).toBe(callsAfterFirstSeek);

    // Scrub back to the clip start: the drift seek clears `ended` on a real
    // element, so simulate that and confirm the resume path still plays.
    Object.defineProperty(el, 'ended', { value: false, configurable: true });
    Object.defineProperty(el, 'paused', { value: true, configurable: true });
    engine.seek(0);
    expect(play.mock.calls.length).toBe(callsAfterFirstSeek + 1);
    engine.destroy();
  });

  it('starts audible video in the Play gesture instead of losing user activation to rAF', () => {
    const play = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(HTMLMediaElement.prototype, 'play', {
      value: play,
      configurable: true,
    });
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 1);
    const store = createDesignerStore();
    store.getState().setMode('video');
    const vo = store.getState().doc.outputs[0] as VideoOutput;
    store.getState().addClip(0, vo.tracks[0].id, clip());
    const engine = new VideoPreviewEngine(store);

    engine.play({ onTick: () => {}, onEnd: () => {} });

    expect(play).toHaveBeenCalledOnce();
    expect(document.querySelector('video')?.muted).toBe(false);
    engine.destroy();
  });

  it('loop playback wraps to 0 instead of ending', async () => {
    vi.useFakeTimers();
    const store = createDesignerStore();
    store.getState().setMode('video');
    store.getState().setVideoDuration(0, 1000);
    const engine = new VideoPreviewEngine(store);

    let ended = 0;
    const ticks: number[] = [];
    engine.play({ loop: true, onTick: (ms) => ticks.push(ms), onEnd: () => ended++ });
    // Two and a half durations' worth of wall time.
    await vi.advanceTimersByTimeAsync(2500);

    expect(ended).toBe(0);
    // Wrapped at least twice: the playhead returned to ~0 after each duration.
    expect(ticks.filter((ms) => ms === 0).length).toBeGreaterThanOrEqual(2);
    engine.destroy();
  });

  it('non-loop playback still ends at the duration', async () => {
    vi.useFakeTimers();
    const store = createDesignerStore();
    store.getState().setMode('video');
    store.getState().setVideoDuration(0, 1000);
    const engine = new VideoPreviewEngine(store);

    let ended = 0;
    engine.play({ onTick: () => {}, onEnd: () => ended++ });
    await vi.advanceTimersByTimeAsync(1500);

    expect(ended).toBe(1);
    engine.destroy();
  });
});

describe('VideoPreviewEngine — follows live document state during playback', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const stubMediaPlayback = () => {
    const play = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(HTMLMediaElement.prototype, 'play', {
      value: play,
      configurable: true,
    });
    Object.defineProperty(HTMLMediaElement.prototype, 'pause', {
      value: vi.fn(),
      configurable: true,
    });
    return play;
  };

  const videoOutput = (
    id: string,
    durationMs: number,
    clips: VideoClip[],
  ): VideoOutput =>
    ({
      id,
      formatId: 'square',
      name: id,
      width: 1080,
      height: 1080,
      fps: 30,
      durationMs,
      tracks: [{ id: `track-${id}`, type: 'video', clips }],
    }) as VideoOutput;

  const storeWithOutputs = (outputs: VideoOutput[]) => {
    const store = createDesignerStore();
    store.setState((state) => ({
      doc: { ...state.doc, mode: 'video', outputs },
      currentOutput: 0,
      playheadMs: 0,
    }));
    return store;
  };

  const audioStore = () => {
    const store = createDesignerStore();
    store.getState().setMode('video');
    store.getState().addTrack(0, 'audio');
    const vo = store.getState().doc.outputs[0] as VideoOutput;
    const track = vo.tracks.find((t) => t.type === 'audio')!;
    store.getState().addClip(0, track.id, {
      id: 'a1',
      startMs: 0,
      endMs: 4000,
      src: 'a.mp3',
      volume: 1,
    } as VideoClip);
    return { store, trackId: track.id };
  };

  it('follows a format switch and the newly visible output duration', async () => {
    vi.useFakeTimers();
    stubMediaPlayback();
    const first = videoOutput('a', 1000, [
      clip({ id: 'a1', startMs: 0, endMs: 1000, src: 'a.mp4' }),
    ]);
    const second = videoOutput('b', 5000, [
      clip({ id: 'b1', startMs: 0, endMs: 5000, src: 'b.mp4' }),
    ]);
    const store = storeWithOutputs([first, second]);
    const engine = new VideoPreviewEngine(store);
    const ticks: number[] = [];
    let ended = 0;

    engine.play({ onTick: (ms) => ticks.push(ms), onEnd: () => ended++ });
    await vi.advanceTimersByTimeAsync(600);
    store.getState().setCurrentOutput(1);
    await vi.advanceTimersByTimeAsync(1400);

    // The old output's 1000 ms duration must not end playback after the
    // switch: the engine is now driving the 5000 ms output.
    expect(ended).toBe(0);
    expect(ticks[ticks.length - 1]).toBeGreaterThan(first.durationMs);
    expect((engine as any).videoElements.has('b1')).toBe(true);
    engine.destroy();
  });

  it('stops at the shorter duration of the output switched to', async () => {
    vi.useFakeTimers();
    stubMediaPlayback();
    const first = videoOutput('a', 5000, [
      clip({ id: 'a1', startMs: 0, endMs: 5000, src: 'a.mp4' }),
    ]);
    const second = videoOutput('b', 700, [
      clip({ id: 'b1', startMs: 0, endMs: 700, src: 'b.mp4' }),
    ]);
    const store = storeWithOutputs([first, second]);
    const engine = new VideoPreviewEngine(store);
    const ticks: number[] = [];
    let ended = 0;

    engine.play({ onTick: (ms) => ticks.push(ms), onEnd: () => ended++ });
    await vi.advanceTimersByTimeAsync(500);
    store.getState().setCurrentOutput(1);
    await vi.advanceTimersByTimeAsync(500);

    expect(ended).toBe(1);
    expect(Math.max(...ticks)).toBe(second.durationMs);
    engine.destroy();
  });

  it('applies clip volume edits made during playback', async () => {
    vi.useFakeTimers();
    stubMediaPlayback();
    const { store, trackId } = audioStore();
    const engine = new VideoPreviewEngine(store);

    engine.play({ onTick: () => {}, onEnd: () => {} });
    await vi.advanceTimersByTimeAsync(100);
    const el = (engine as any).audioElements.get('a1') as HTMLAudioElement;
    expect(el).toBeTruthy();
    expect(el.volume).toBeCloseTo(1);

    store.getState().updateClipSilent(0, trackId, 'a1', { volume: 0.2 });
    await vi.advanceTimersByTimeAsync(100);

    expect(el.volume).toBeCloseTo(0.2);
    engine.destroy();
  });

  it('follows a clip source replacement made during playback', async () => {
    vi.useFakeTimers();
    stubMediaPlayback();
    const { store, trackId } = audioStore();
    const engine = new VideoPreviewEngine(store);

    engine.play({ onTick: () => {}, onEnd: () => {} });
    await vi.advanceTimersByTimeAsync(100);
    const el = (engine as any).audioElements.get('a1') as HTMLAudioElement;
    expect(el.getAttribute('src')).toBe('a.mp3');

    store.getState().updateClipSilent(0, trackId, 'a1', { src: 'b.mp3' });
    await vi.advanceTimersByTimeAsync(100);

    expect(el.getAttribute('src')).toBe('b.mp3');
    engine.destroy();
  });

  it('stops driving a clip deleted during playback', async () => {
    vi.useFakeTimers();
    const play = stubMediaPlayback();
    const { store, trackId } = audioStore();
    const engine = new VideoPreviewEngine(store);

    engine.play({ onTick: () => {}, onEnd: () => {} });
    await vi.advanceTimersByTimeAsync(100);
    expect((engine as any).audioElements.has('a1')).toBe(true);
    const callsBeforeDelete = play.mock.calls.length;

    store.getState().removeClip(0, trackId, 'a1');
    await vi.advanceTimersByTimeAsync(200);

    expect(play.mock.calls.length).toBe(callsBeforeDelete);
    engine.destroy();
  });
});

describe('VideoPreviewEngine — keyframed volume and pitch', () => {
  const stubMedia = () => {
    Object.defineProperty(HTMLMediaElement.prototype, 'play', {
      value: vi.fn().mockResolvedValue(undefined),
      configurable: true,
    });
    Object.defineProperty(HTMLMediaElement.prototype, 'pause', {
      value: vi.fn(),
      configurable: true,
    });
  };

  const audioStoreWithClip = (clip: Partial<VideoClip>, trackGain?: number) => {
    const store = createDesignerStore();
    store.getState().setMode('video');
    store.getState().addTrack(0, 'audio');
    const vo = store.getState().doc.outputs[0] as VideoOutput;
    const audioTrack = vo.tracks.find((t) => t.type === 'audio')!;
    store.getState().addClip(0, audioTrack.id, {
      id: 'a1',
      startMs: 0,
      endMs: 2000,
      src: 'https://example.com/a.mp3',
      ...clip,
    } as VideoClip);
    if (trackGain !== undefined) {
      store.getState().setTrackGain(0, audioTrack.id, trackGain);
    }
    return store;
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('applies the interpolated volume at the playhead, times track gain', () => {
    stubMedia();
    const store = audioStoreWithClip(
      {
        keyframes: [
          { tMs: 0, props: { volume: 0 } },
          { tMs: 2000, props: { volume: 1 } },
        ],
      },
      0.5
    );
    const engine = new VideoPreviewEngine(store);
    engine.seek(1000);
    const el = (engine as any).audioElements.get('a1') as HTMLAudioElement;
    expect(el).toBeTruthy();
    // Halfway up a linear 0→1 ramp, × 0.5 track gain.
    expect(el.volume).toBeCloseTo(0.25, 6);
    engine.destroy();
  });

  it('falls back to the base volume when no keyframe sets volume', () => {
    stubMedia();
    const store = audioStoreWithClip({
      volume: 0.6,
      keyframes: [{ tMs: 0, props: { x: 5 } }],
    });
    const engine = new VideoPreviewEngine(store);
    engine.seek(1000);
    const el = (engine as any).audioElements.get('a1') as HTMLAudioElement;
    expect(el.volume).toBeCloseTo(0.6, 6);
    engine.destroy();
  });

  it('drives a VIDEO element’s audio from the keyframes too, and keeps pitch', () => {
    stubMedia();
    const store = createDesignerStore();
    store.getState().setMode('video');
    const vo = store.getState().doc.outputs[0] as VideoOutput;
    const videoTrack = vo.tracks.find((t) => t.type === 'video');
    // A fresh store may have no video track yet — add one if so.
    const trackId = videoTrack
      ? videoTrack.id
      : (() => {
          store.getState().addTrack(0, 'video');
          const vo2 = store.getState().doc.outputs[0] as VideoOutput;
          return vo2.tracks.find((t) => t.type === 'video')!.id;
        })();
    store.getState().addClip(0, trackId, {
      id: 'v1',
      startMs: 0,
      endMs: 2000,
      src: 'https://example.com/v.mp4',
      speed: 2,
      keyframes: [
        { tMs: 0, props: { volume: 0.2 } },
        { tMs: 2000, props: { volume: 0.8 } },
      ],
    } as VideoClip);

    const engine = new VideoPreviewEngine(store);
    engine.seek(1000);
    const el = (engine as any).videoElements.get('v1') as HTMLVideoElement;
    expect(el).toBeTruthy();
    expect(el.volume).toBeCloseTo(0.5, 6);
    expect(el.playbackRate).toBe(2);
    // Explicit pitch preservation — ffmpeg's atempo on the export path is
    // pitch-preserving, so the preview must not chipmunk either.
    expect(el.preservesPitch).toBe(true);
    engine.destroy();
  });
});


describe('speed ramping in the preview', () => {
  const rampClip = (over: Partial<VideoClip> = {}): VideoClip =>
    ({
      id: 'r1',
      startMs: 0,
      endMs: 4000,
      src: 'a.mp4',
      speedCurve: [
        { atMs: 0, speed: 1 },
        { atMs: 1000, speed: 3 },
      ],
      ...over,
    }) as VideoClip;

  it('sourceTimeForPlayhead IS the shared module implementation (no local copy)', () => {
    // The drift pin: if video-preview ever grows its own mapping again, the
    // frame page (injected from the same module) and the preview diverge.
    expect(sourceTimeForPlayhead).toBe(sharedSourceTimeForPlayhead);
  });

  it('maps a ramped clip through the integrated curve', () => {
    // Trapezoid over [0,1000]: (1+3)/2*1000 = 2000 source ms, then a 3× hold.
    expect(sourceTimeForPlayhead(rampClip(), 1000)).toBeCloseTo(2000, 9);
    expect(sourceTimeForPlayhead(rampClip(), 4000)).toBeCloseTo(2000 + 3 * 3000, 9);
    expect(sourceTimeForPlayhead(rampClip(), 500)).toBeCloseTo(750, 9);
  });

  it('keeps constant-speed and freeze behavior byte-identical to before', () => {
    expect(sourceTimeForPlayhead(clip({ speed: 2, trimInMs: 100 }), 1500)).toBe(3100);
    expect(sourceTimeForPlayhead(clip({ speed: 0, trimInMs: 250 }), 2000)).toBe(250);
    expect(sourceTimeForPlayhead(clip({ freezeAtMs: 1000, speed: 2 }), 4500)).toBe(4000);
  });

  it('drives a ramped video element at the curve’s instantaneous rate per tick', () => {
    const store = createDesignerStore();
    store.getState().setMode('video');
    const vo = store.getState().doc.outputs[0] as VideoOutput;
    const trackId = vo.tracks[0].id;
    store.getState().addClip(0, trackId, {
      id: 'v1',
      startMs: 0,
      endMs: 4000,
      src: 'https://example.com/v.mp4',
      speedCurve: [
        { atMs: 0, speed: 1 },
        { atMs: 1000, speed: 3 },
      ],
    } as VideoClip);

    const engine = new VideoPreviewEngine(store);
    engine.seek(500);
    const el = (engine as any).videoElements.get('v1') as HTMLVideoElement;
    expect(el).toBeTruthy();
    // Mid-segment the curve reads 2×; pitch preservation stays on.
    expect(el.playbackRate).toBeCloseTo(2, 6);
    expect(el.preservesPitch).toBe(true);
    // The seek target is the integrated source time (750ms at t=500).
    expect(el.currentTime).toBeCloseTo(0.75, 6);
    engine.destroy();
  });
});

describe('composeClipsAtPlayhead — hidden tracks and transition semantics', () => {
  const transitionVo = (
    type: 'fade' | 'dissolve' | 'wipe' | 'blur' | 'zoom',
    durationMs = 1000
  ): VideoOutput =>
    ({
      id: 'o1',
      formatId: 'square',
      name: 'Out',
      width: 1080,
      height: 1080,
      fps: 30,
      durationMs: 10000,
      tracks: [
        {
          id: 't1',
          type: 'video',
          clips: [
            clip({ id: 'a', startMs: 0, endMs: 4000, width: 200, height: 100, transitionOut: { type, durationMs } }),
            clip({ id: 'b', startMs: 4000, endMs: 8000, width: 200, height: 100, transitionIn: { type, durationMs } }),
          ],
        },
      ],
    }) as VideoOutput;

  const propsOf = (vo: VideoOutput, ms: number, id: string) =>
    composeClipsAtPlayhead(vo, ms).find((c) => c.clip.id === id)?.props;

  it('a hidden track composes nothing (mirrors the frame renderer)', () => {
    const vo = voWith([clip()]) as VideoOutput & { tracks: VideoTrack[] };
    vo.tracks[0].hidden = true;
    expect(composeClipsAtPlayhead(vo, 1000)).toHaveLength(0);
  });

  it('fade goes THROUGH BLACK — both clips are invisible at the window midpoint', () => {
    const vo = transitionVo('fade');
    expect(propsOf(vo, 3500, 'a')?.opacity).toBe(0);
    expect(propsOf(vo, 3500, 'b')?.opacity).toBe(0);
    // First half belongs to the outgoing clip, second half to the incoming.
    expect(propsOf(vo, 3250, 'a')?.opacity).toBeCloseTo(0.5, 6);
    expect(propsOf(vo, 3250, 'b')?.opacity).toBe(0);
    expect(propsOf(vo, 3750, 'a')?.opacity).toBe(0);
    expect(propsOf(vo, 3750, 'b')?.opacity).toBeCloseTo(0.5, 6);
  });

  it('dissolve cross-mixes at the midpoint (the ramp fade used to share)', () => {
    const vo = transitionVo('dissolve');
    expect(propsOf(vo, 3500, 'a')?.opacity).toBeCloseTo(0.5, 6);
    expect(propsOf(vo, 3500, 'b')?.opacity).toBeCloseTo(0.5, 6);
  });

  it('wipe keeps both clips fully opaque and slides only the incoming one', () => {
    const vo = transitionVo('wipe');
    const out = propsOf(vo, 3500, 'a');
    expect(out?.opacity).toBe(1);
    expect(out?.x).toBeCloseTo(0, 6);
    const inc = propsOf(vo, 3500, 'b');
    expect(inc?.opacity).toBe(1);
    // Halfway in from the left: -((1 - 0.5) * 200).
    expect(inc?.x).toBeCloseTo(-100, 6);
  });

  it('blur ramps blurPx inversely to each clip\'s opacity', () => {
    const vo = transitionVo('blur');
    expect(propsOf(vo, 3000, 'a')?.blurPx ?? 0).toBeCloseTo(0, 6);
    expect(propsOf(vo, 4000, 'a')?.blurPx).toBeCloseTo(24, 6);
    expect(propsOf(vo, 3000, 'b')?.blurPx).toBeCloseTo(24, 6);
    expect(propsOf(vo, 4000, 'b')?.blurPx ?? 0).toBeCloseTo(0, 6);
  });

  it('zoom scales the incoming clip up into place', () => {
    const vo = transitionVo('zoom');
    const inc = propsOf(vo, 3000, 'b');
    expect(inc?.width).toBeCloseTo(120, 6); // 200 × 0.6
    const out = propsOf(vo, 4000, 'a');
    expect(out?.width).toBeCloseTo(280, 6); // 200 × 1.4
  });
});

describe('VideoPreviewEngine — hidden tracks', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a hidden audio track never spins up a media element (like a muted one)', () => {
    const store = createDesignerStore();
    store.getState().setMode('video');
    store.getState().addTrack(0, 'audio');
    const vo = store.getState().doc.outputs[0] as VideoOutput;
    const audioTrack = vo.tracks.find((t) => t.type === 'audio')!;
    store.getState().addClip(0, audioTrack.id, {
      id: 'a1',
      startMs: 0,
      endMs: 2000,
      src: 'https://example.com/a.mp3',
    } as VideoClip);
    store.getState().setTrackHidden(0, audioTrack.id, true);

    const engine = new VideoPreviewEngine(store);
    engine.seek(1000);
    expect((engine as any).audioElements.size).toBe(0);
    engine.destroy();
  });
});
describe('fadeGainAt — preview mirrors the export afade ramps', () => {
  it('is 1 for a clip without fades', () => {
    expect(fadeGainAt(clip(), 0)).toBe(1);
    expect(fadeGainAt(clip(), 2000)).toBe(1);
  });

  it('ramps up linearly over fadeInMs from the clip start', () => {
    const c = clip({ startMs: 1000, endMs: 5000, fadeInMs: 1000 });
    expect(fadeGainAt(c, 0)).toBe(0);
    expect(fadeGainAt(c, 500)).toBeCloseTo(0.5);
    expect(fadeGainAt(c, 1000)).toBe(1);
    expect(fadeGainAt(c, 3000)).toBe(1);
  });

  it('ramps down linearly over fadeOutMs toward the clip end', () => {
    const c = clip({ startMs: 0, endMs: 4000, fadeOutMs: 1000 });
    expect(fadeGainAt(c, 2000)).toBe(1);
    expect(fadeGainAt(c, 3500)).toBeCloseTo(0.5);
    expect(fadeGainAt(c, 4000)).toBe(0);
  });

  it('counts the freeze window toward the fade-out end (like getClipVisualState)', () => {
    const c = clip({ startMs: 0, endMs: 4000, freezeAtMs: 1000, fadeOutMs: 1000 });
    // Effective end is 5000 — at 4000 the fade has not started yet.
    expect(fadeGainAt(c, 4000)).toBe(1);
    expect(fadeGainAt(c, 4500)).toBeCloseTo(0.5);
    expect(fadeGainAt(c, 5000)).toBe(0);
  });
});

describe('VideoPreviewEngine — in-place src swap (regenerate)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a regenerated clip keeps its id but the cached audio element follows the new src', () => {
    Object.defineProperty(HTMLMediaElement.prototype, 'play', {
      value: vi.fn().mockResolvedValue(undefined),
      configurable: true,
    });
    Object.defineProperty(HTMLMediaElement.prototype, 'pause', {
      value: vi.fn(),
      configurable: true,
    });
    Object.defineProperty(HTMLMediaElement.prototype, 'load', {
      value: vi.fn(),
      configurable: true,
    });

    const store = createDesignerStore();
    store.getState().setMode('video');
    store.getState().addTrack(0, 'audio');
    const vo = store.getState().doc.outputs[0] as VideoOutput;
    const audioTrack = vo.tracks.find((t) => t.type === 'audio')!;
    store.getState().addClip(0, audioTrack.id, {
      id: 'a1',
      startMs: 0,
      endMs: 2000,
      src: 'https://example.com/take-1.mp3',
    } as VideoClip);

    const engine = new VideoPreviewEngine(store);
    engine.seek(1000);
    const el = (engine as any).audioElements.get('a1') as HTMLAudioElement;
    expect(el.getAttribute('src')).toBe('https://example.com/take-1.mp3');

    // Regenerate swaps the src in place, same clip id — and clears the
    // demoted-media flag too, or a previously-failed clip would stay dead
    // after a successful regenerate.
    store.getState().updateClipSilent(0, audioTrack.id, 'a1', {
      src: 'https://example.com/take-2.mp3',
    });
    engine.seek(1000);
    expect((engine as any).audioElements.size).toBe(1);
    expect(el.getAttribute('src')).toBe('https://example.com/take-2.mp3');
    engine.destroy();
  });
});

describe('VideoPreviewEngine — failed media demotion', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const stubMedia = () => {
    Object.defineProperty(HTMLMediaElement.prototype, 'play', {
      value: vi.fn().mockResolvedValue(undefined),
      configurable: true,
    });
    Object.defineProperty(HTMLMediaElement.prototype, 'pause', {
      value: vi.fn(),
      configurable: true,
    });
  };

  const audioStore = () => {
    const store = createDesignerStore();
    store.getState().setMode('video');
    store.getState().addTrack(0, 'audio');
    const vo = store.getState().doc.outputs[0] as VideoOutput;
    const audioTrack = vo.tracks.find((t) => t.type === 'audio')!;
    store.getState().addClip(0, audioTrack.id, {
      id: 'a1',
      startMs: 0,
      endMs: 2000,
      src: 'https://example.com/dead.mp3',
    } as VideoClip);
    return store;
  };

  it('logs and demotes a clip whose element errors, and stops driving it', () => {
    stubMedia();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = audioStore();
    const engine = new VideoPreviewEngine(store);
    engine.seek(1000);
    const el = (engine as any).audioElements.get('a1') as HTMLAudioElement;
    expect(el).toBeTruthy();

    el.dispatchEvent(new Event('error'));

    expect((engine as any).failedMedia.has('a1')).toBe(true);
    // The log carries the clip id AND src — the two things needed to find the
    // dead artifact.
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('a1'));
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('dead.mp3'));

    // Demoted: the per-tick path no longer seeks or plays the dead element.
    (el.play as ReturnType<typeof vi.fn>).mockClear();
    engine.seek(1500);
    expect(el.play).not.toHaveBeenCalled();
    engine.destroy();
  });

  it('a sibling clip keeps playing after another clip errors', () => {
    stubMedia();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = audioStore();
    const vo = store.getState().doc.outputs[0] as VideoOutput;
    const audioTrack = vo.tracks.find((t) => t.type === 'audio')!;
    store.getState().addClip(0, audioTrack.id, {
      id: 'a2',
      startMs: 0,
      endMs: 2000,
      src: 'https://example.com/fine.mp3',
    } as VideoClip);

    const engine = new VideoPreviewEngine(store);
    engine.seek(1000);
    const dead = (engine as any).audioElements.get('a1') as HTMLAudioElement;
    const fine = (engine as any).audioElements.get('a2') as HTMLAudioElement;
    dead.dispatchEvent(new Event('error'));

    (fine.play as ReturnType<typeof vi.fn>).mockClear();
    engine.seek(1500);
    expect(fine.play).toHaveBeenCalled();
    engine.destroy();
  });
});


describe('motion path preview composition', () => {
  it('applies path displacement at several preview timestamps', () => {
    const moving = clip({
      endMs: 4001,
      x: 10, y: 20,
      motionPath: {
        points: [{ x: 10, y: 20, tMs: 0 }, { x: 110, y: 120, tMs: 4000 }],
      },
    });
    for (const [time, x, y] of [[0, 10, 20], [1000, 35, 45], [2000, 60, 70], [4000, 110, 120]]) {
      const composed = composeClipsAtPlayhead(voWith([moving]), time);
      expect(composed[0].props).toMatchObject({ x, y });
    }
  });
});
