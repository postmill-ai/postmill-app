import { describe, expect, it } from 'vitest';
import type { DesignerElement } from '../designer.store';
import {
  generatedLayerName,
  layerDisplayName,
  sanitizeMediaLayerName,
} from './layer-presentation';

const element = (id: string, patch: Partial<DesignerElement> = {}): DesignerElement => ({
  id,
  type: 'image',
  x: 0,
  y: 0,
  width: 20,
  height: 20,
  rotation: 0,
  opacity: 1,
  locked: false,
  hidden: false,
  ...patch,
} as DesignerElement);

describe('layer presentation names', () => {
  it('preserves explicit names and derives text from its current content', () => {
    const named = element('named', { name: 'Background photo' });
    const text = element('text', { type: 'text', text: 'A useful headline' });
    expect(layerDisplayName([named, text], named)).toBe('Background photo');
    expect(layerDisplayName([named, text], text)).toBe('A useful headline');
    expect(generatedLayerName([], text)).toBeUndefined();
  });

  it('gives legacy unnamed rows deterministic numbered type labels', () => {
    const rows = [element('one'), element('two'), element('group', { type: 'group' })];
    expect(layerDisplayName(rows, rows[0])).toBe('Image 1');
    expect(layerDisplayName(rows, rows[1])).toBe('Image 2');
    expect(layerDisplayName(rows, rows[2])).toBe('Group 1');
  });

  it('generates unique names without exposing element or file ids', () => {
    const rows = [element('one', { name: 'Image 1' }), element('two', { name: 'Image 2' })];
    const name = generatedLayerName(rows, element('internal-element-id', { fileId: 'secret-file-id' }));
    expect(name).toBe('Image 3');
    expect(name).not.toContain('internal-element-id');
    expect(name).not.toContain('secret-file-id');
  });

  it('uses descriptive shape, fill, and adjustment labels', () => {
    expect(layerDisplayName([], element('shape', { type: 'shape', shape: 'rect' }))).toBe('Rect 1');
    expect(layerDisplayName([], element('fill', { type: 'fill', fillStyle: { type: 'solid', color: '#fff' } }))).toBe('Solid Fill 1');
    expect(layerDisplayName([], element('adjustment', {
      type: 'adjustment', adjustment: { type: 'color-balance', values: {} },
    } as Partial<DesignerElement>))).toBe('Color Balance 1');
  });
});

describe('sanitizeMediaLayerName', () => {
  it('uses a bounded human media basename without its extension', () => {
    expect(sanitizeMediaLayerName('Campaigns/Summer launch.final.PNG')).toBe('Summer launch.final');
    expect(sanitizeMediaLayerName(`  ${'long-name'.repeat(20)}.jpg  `)).toHaveLength(80);
  });

  it('rejects blank names and internal-looking identifiers', () => {
    expect(sanitizeMediaLayerName()).toBeUndefined();
    expect(sanitizeMediaLayerName('file_abcdef1234567890.png')).toBeUndefined();
    expect(sanitizeMediaLayerName('123e4567-e89b-42d3-a456-426614174000.png')).toBeUndefined();
    expect(sanitizeMediaLayerName('clx1234567890abcdefghijk.png')).toBeUndefined();
  });
});
