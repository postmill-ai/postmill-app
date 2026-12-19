import { describe, expect, it } from 'vitest';
import { clampFreezeAtMs, maxFreezeAtMs } from './clip-freeze';

const clip = (endMs: number, id?: string) => ({ id, endMs });
const track = (...clips: { id: string; startMs: number; endMs: number }[]) => clips;

describe('freeze-tail bounds', () => {
  it('allows a freeze that fits before the output end', () => {
    expect(maxFreezeAtMs(clip(8000), [], 10_000)).toBe(2000);
    expect(clampFreezeAtMs(1500, clip(8000), [], 10_000)).toBe(1500);
  });

  it('clamps a freeze to the room before the output end', () => {
    expect(clampFreezeAtMs(4000, clip(8000), [], 10_000)).toBe(2000);
  });

  it('clamps a freeze to the room before the next clip on the track', () => {
    const clips = track(
      { id: 'a', startMs: 4000, endMs: 8000 },
      { id: 'b', startMs: 9000, endMs: 10_000 }
    );
    expect(maxFreezeAtMs(clip(8000, 'a'), clips, 10_000)).toBe(1000);
    expect(clampFreezeAtMs(4000, clip(8000, 'a'), clips, 10_000)).toBe(1000);
  });

  it('leaves no freeze room when the next clip starts at the base end', () => {
    const clips = track(
      { id: 'a', startMs: 4000, endMs: 8000 },
      { id: 'b', startMs: 8000, endMs: 10_000 }
    );
    expect(clampFreezeAtMs(4000, clip(8000, 'a'), clips, 10_000)).toBe(0);
  });

  it('does not treat the clip itself as the next clip', () => {
    expect(
      maxFreezeAtMs(
        clip(8000, 'a'),
        track({ id: 'a', startMs: 4000, endMs: 8000 }),
        10_000
      ),
    ).toBe(2000);
  });

  it('returns zero for out-of-bounds or invalid input', () => {
    expect(maxFreezeAtMs(clip(12_000), [], 10_000)).toBe(0);
    expect(clampFreezeAtMs(-500, clip(4000), [], 10_000)).toBe(0);
    expect(clampFreezeAtMs(Number.NaN, clip(4000), [], 10_000)).toBe(0);
  });
});
