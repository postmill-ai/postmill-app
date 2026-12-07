import { describe, expect, it } from 'vitest';
import {
  clipCreationHistoryLabel,
  clipPatchHistoryLabel,
  elementCreationHistoryLabel,
  elementPatchHistoryLabel,
} from './history-labels';

describe('history action labels', () => {
  it.each([
    [{ x: 20 }, 'Move layer'],
    [{ width: 200 }, 'Resize layer'],
    [{ fill: '#fff' }, 'Change fill color'],
    [{ stroke: '#fff' }, 'Change stroke color'],
    [{ text: 'Updated' }, 'Edit text'],
    [{ fontFamily: 'Arial' }, 'Format text'],
    [{ rotation: 20 }, 'Rotate layer'],
  ])('labels element patch %o as %s', (patch, label) => {
    expect(elementPatchHistoryLabel(patch)).toBe(label);
  });

  it.each([
    [{ startMs: 100, endMs: 500 }, 'Edit clip timing'],
    [{ x: 20 }, 'Move clip'],
    [{ fill: '#fff' }, 'Change clip color'],
    [{ volume: 0.5 }, 'Change volume'],
    [{ fadeInMs: 100 }, 'Edit audio fades'],
  ])('labels clip patch %o as %s', (patch, label) => {
    expect(clipPatchHistoryLabel(patch)).toBe(label);
  });

  it('uses readable names for created layers and clips', () => {
    expect(elementCreationHistoryLabel('shape')).toBe('Add shape');
    expect(elementCreationHistoryLabel('text')).toBe('Add text');
    expect(clipCreationHistoryLabel('caption')).toBe('Add caption');
    expect(clipCreationHistoryLabel('video')).toBe('Add video clip');
  });

  it('keeps a specific fallback for uncommon patches', () => {
    expect(elementPatchHistoryLabel({ custom: true })).toBe('Edit layer');
    expect(clipPatchHistoryLabel({ custom: true })).toBe('Edit clip');
  });
});
