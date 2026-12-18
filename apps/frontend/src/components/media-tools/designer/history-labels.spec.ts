import { describe, expect, it } from 'vitest';
import {
  clipCreationHistoryLabel,
  clipPatchHistoryLabel,
  elementCreationHistoryLabel,
  elementPatchHistoryLabel,
} from './history-labels';

describe('history action labels', () => {
  it.each([
    [{ x: 20 }, 'move_layer'],
    [{ width: 200 }, 'resize_layer'],
    [{ fill: '#fff' }, 'change_fill_color'],
    [{ stroke: '#fff' }, 'change_stroke_color'],
    [{ text: 'Updated' }, 'edit_text'],
    [{ fontFamily: 'Arial' }, 'format_text'],
    [{ rotation: 20 }, 'rotate_layer'],
  ])('labels element patch %o as %s', (patch, label) => {
    expect(elementPatchHistoryLabel(patch)).toBe(label);
  });

  it.each([
    [{ startMs: 100, endMs: 500 }, 'edit_clip_timing'],
    [{ x: 20 }, 'move_clip'],
    [{ fill: '#fff' }, 'change_clip_color'],
    [{ volume: 0.5 }, 'change_volume'],
    [{ fadeInMs: 100 }, 'edit_audio_fades'],
  ])('labels clip patch %o as %s', (patch, label) => {
    expect(clipPatchHistoryLabel(patch)).toBe(label);
  });

  it('uses readable names for created layers and clips', () => {
    expect(elementCreationHistoryLabel('shape')).toBe('add_shape');
    expect(elementCreationHistoryLabel('text')).toBe('add_text');
    expect(clipCreationHistoryLabel('caption')).toBe('add_caption');
    expect(clipCreationHistoryLabel('video')).toBe('add_video_clip');
  });

  it('keeps a specific fallback for uncommon patches', () => {
    expect(elementPatchHistoryLabel({ custom: true })).toBe('edit_layer');
    expect(clipPatchHistoryLabel({ custom: true })).toBe('edit_clip');
  });
});
