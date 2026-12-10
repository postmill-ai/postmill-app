import { describe, expect, it } from 'vitest';
import { captionWordStates } from '@postmill-ai/nestjs-libraries/media/designer-doc/caption-styles';
import { applyTextReveal, textRevealProgress } from '@postmill-ai/nestjs-libraries/media/designer-doc/text-reveal';
import { createDesignerStore, type VideoClip, type VideoOutput } from './designer.store';
import { commitCaptionClips, freezeFrameAt } from './video-output-actions';

const videoStore = () => {
  const store = createDesignerStore();
  store.getState().setMode('video');
  const trackId = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].id;
  store.getState().addClip(0, trackId, {
    id: 'source', startMs: 0, endMs: 4000, trimInMs: 250,
    src: 'https://example.com/video.mp4', x: 10, y: 20, width: 640, height: 360,
  });
  return { store, trackId };
};

const timedStore = (trackType: 'text' | 'caption') => {
  const store = createDesignerStore();
  store.getState().setMode('video');
  store.getState().addTrack(0, trackType);
  const output = store.getState().doc.outputs[0] as VideoOutput;
  const trackId = output.tracks.find((track) => track.type === trackType)!.id;
  store.getState().addClip(0, trackId, { id: 'source', startMs: 0, endMs: 4000 });
  return { store, trackId };
};

const frozenClips = (store: ReturnType<typeof videoStore>['store']) =>
  (store.getState().doc.outputs[0] as VideoOutput).tracks.flatMap((track) => track.clips);

describe('video output actions', () => {
  it('splits a Freeze Frame with source-time geometry and one undoable commit', () => {
    const { store, trackId } = videoStore();
    store.getState().setPlayhead(1500);
    const historyLength = store.getState().history.length;

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

    const output = store.getState().doc.outputs[0] as VideoOutput;
    expect(output.tracks[0].clips).toHaveLength(3);
    expect(output.tracks[0].clips[0]).toMatchObject({ startMs: 0, endMs: 1500 });
    expect(output.tracks[0].clips[1]).toMatchObject({
      startMs: 1500, endMs: 3500, speed: 0, trimInMs: 1750,
      x: 10, y: 20, width: 640, height: 360,
    });
    expect(output.tracks[0].clips[2]).toMatchObject({ startMs: 3500, trimInMs: 1750 });
    expect(store.getState().history).toHaveLength(historyLength + 1);

    store.getState().undo();
    expect((store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips).toHaveLength(1);
  });

  it('rejects Freeze Frame on a frozen output without history changes', () => {
    const { store, trackId } = videoStore();
    store.getState().setPlayhead(1500);
    store.getState().setOutputFrozen(0, true);
    const before = store.getState().doc;
    const historyLength = store.getState().history.length;

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(false);
    expect(store.getState().doc).toBe(before);
    expect(store.getState().history).toHaveLength(historyLength);
  });

  it('commits and rejects caption batches through the same guarded action', () => {
    const { store } = videoStore();
    const clips = [{ id: 'caption', startMs: 0, endMs: 1000, text: 'Caption' }] as VideoClip[];
    const historyLength = store.getState().history.length;

    expect(commitCaptionClips(store, 0, clips)).toBe(true);
    let output = store.getState().doc.outputs[0] as VideoOutput;
    expect(output.tracks.find((track) => track.type === 'caption')?.clips[0].text).toBe('Caption');
    expect(store.getState().history).toHaveLength(historyLength + 1);

    store.getState().setOutputFrozen(0, true);
    const before = store.getState().doc;
    const frozenHistoryLength = store.getState().history.length;
    expect(commitCaptionClips(store, 0, [{ ...clips[0], id: 'blocked', text: 'Blocked' }])).toBe(false);
    output = store.getState().doc.outputs[0] as VideoOutput;
    expect(store.getState().doc).toBe(before);
    expect(store.getState().history).toHaveLength(frozenHistoryLength);
  });

  it('holds a text reveal at the cut and resumes it on the continuation', () => {
    const { store, trackId } = timedStore('text');
    const text = '0123456789';
    const textReveal = { mode: 'chars' as const, durationMs: 4000 };
    store.getState().updateClip(0, trackId, 'source', { text, textReveal });
    store.getState().setPlayhead(500);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);
    const [first, hold, resumed] = frozenClips(store);
    expect(first.startMs).toBe(0);
    expect(first.endMs).toBe(500);
    expect(hold).toMatchObject({ startMs: 500, endMs: 2500, speed: 0 });
    expect(resumed).toMatchObject({ startMs: 2500, endMs: 4000 });

    for (const ms of [0, 100, 250, 499]) {
      expect(textRevealProgress(first.textReveal!, ms, 500)).toBe(
        textRevealProgress(textReveal, ms, 4000)
      );
      expect(applyTextReveal(text, first.textReveal, ms, 500)).toBe(
        applyTextReveal(text, textReveal, ms, 4000)
      );
    }

    // A speed-0 hold samples timed text at its first frame, so the reveal
    // stays exactly at the cut's progress for the whole hold.
    const cutProgress = textRevealProgress(textReveal, 500, 4000);
    expect(hold.textReveal?.offsetMs).toBe(500);
    expect(textRevealProgress(hold.textReveal!, 0, hold.endMs - hold.startMs)).toBe(cutProgress);

    for (const ms of [0, 100, 500, 1000, 1499]) {
      expect(applyTextReveal(text, resumed.textReveal, ms, 1500)).toBe(
        applyTextReveal(text, textReveal, 2500 + ms, 4000)
      );
    }
  });

  it('holds caption states at the cut and resumes their timing', () => {
    const { store, trackId } = timedStore('caption');
    const style = { preset: 'karaoke' as const };
    const words = [
      { word: 'before', startMs: 0, endMs: 600 },
      { word: 'at-cut', startMs: 1200, endMs: 1900 },
      { word: 'after', startMs: 2800, endMs: 3400 },
    ];
    store.getState().updateClip(0, trackId, 'source', {
      text: 'before at-cut after',
      words,
      captionStyle: style,
    });
    store.getState().setPlayhead(500);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);
    const [first, hold, resumed] = frozenClips(store);

    // Words stay identical (the line never reflows); the elapsed time rides
    // the clip-local offset, and the hold samples it at 0 like the renderers.
    expect(first.words).toEqual(words);
    expect(first.wordsOffsetMs).toBeUndefined();
    expect(hold.words).toEqual(words);
    expect(hold.wordsOffsetMs).toBe(500);
    expect(resumed.words).toEqual(words);
    expect(resumed.wordsOffsetMs).toBe(2500);

    expect(captionWordStates(hold.words!, hold.wordsOffsetMs!, style)).toEqual(
      captionWordStates(words, 500, style)
    );
    for (const ms of [0, 200, 300, 500, 1000, 1499]) {
      expect(captionWordStates(resumed.words!, ms + resumed.wordsOffsetMs!, style)).toEqual(
        captionWordStates(words, 2500 + ms, style)
      );
    }
  });
});
