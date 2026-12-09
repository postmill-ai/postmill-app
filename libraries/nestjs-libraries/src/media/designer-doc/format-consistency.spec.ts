import { describe, expect, it } from 'vitest';
import type { DesignerDoc, DesignerElement, DesignerOutput } from './designer-doc.schema';
import {
  analyzeImageFormatConsistency,
  consistencyBoxOutsideCanvas,
  findMissingLinkedElements,
  findOffCanvasText,
  rotatedConsistencyBox,
} from './format-consistency';

const element = (id: string, patch: Partial<DesignerElement> = {}): DesignerElement => ({
  id,
  originId: id,
  type: 'text',
  text: 'Headline',
  x: 20,
  y: 20,
  width: 200,
  height: 60,
  rotation: 0,
  opacity: 1,
  locked: false,
  hidden: false,
  ...patch,
} as DesignerElement);

const output = (id: string, children: DesignerElement[], patch: Partial<DesignerOutput> = {}): DesignerOutput => ({
  id,
  formatId: id,
  name: id,
  width: 1000,
  height: 500,
  background: '#fff',
  contentLinkGroup: 'linked',
  children,
  ...patch,
});

const doc = (outputs: DesignerOutput[]): DesignerDoc => ({
  version: 17,
  mode: 'image',
  outputs,
});

describe('format consistency', () => {
  it('rotates bounds around the element origin and checks every canvas edge', () => {
    const rotated = rotatedConsistencyBox({
      x: 550, y: 500, width: 100, height: 200, pivotX: 500, pivotY: 500,
    }, 90);
    expect(rotated).toEqual({ x: 300, y: 550, width: 200, height: 100 });
    expect(consistencyBoxOutsideCanvas({ x: 0, y: 0, width: 100, height: 100 }, { width: 100, height: 100 })).toBe(false);
    expect(consistencyBoxOutsideCanvas({ x: 51, y: 0, width: 50, height: 100 }, { width: 100, height: 100 })).toBe(true);
    expect(consistencyBoxOutsideCanvas({ x: 0, y: -1, width: 100, height: 100 }, { width: 100, height: 100 })).toBe(true);
  });

  it('reports visible off-canvas text on every page and ignores hidden text', () => {
    const primary = output('primary', [
      element('inside'),
      element('hidden', { x: 2000, hidden: true }),
      element('transparent', { x: 2000, opacity: 0 }),
    ], {
      pages: [{ id: 'page-2', children: [element('page-two', { x: 950, width: 100 })] }],
    });
    const result = findOffCanvasText(doc([primary]));
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ outputIndex: 0, pageNumber: 1, elementId: 'page-two' });
  });

  it('finds primary elements missing only from linked outputs', () => {
    const primary = output('primary', [
      element('headline'),
      element('qr', { type: 'image' }),
      element('logo', { type: 'image' }),
    ]);
    const target = output('target', [element('target-headline', { originId: 'headline' })]);
    const independent = output('independent', [], { contentLinkGroup: 'independent' });
    const result = findMissingLinkedElements(doc([primary, target, independent]));
    expect(result.findings).toEqual([
      expect.objectContaining({ outputIndex: 1, originId: 'qr', elementType: 'image' }),
      expect.objectContaining({ outputIndex: 1, originId: 'logo', elementType: 'image' }),
    ]);
  });

  it('does not report hidden primary elements or present hidden target copies as missing', () => {
    const primary = output('primary', [
      element('visible'),
      element('hidden-source', { hidden: true }),
    ]);
    const target = output('target', [
      element('target-visible', { originId: 'visible', hidden: true }),
    ]);
    expect(findMissingLinkedElements(doc([primary, target])).findings).toEqual([]);
  });

  it('uses shared origins for legacy linked outputs and does not guess independent copies', () => {
    const primary = output('primary', [element('headline'), element('qr')], { contentLinkGroup: undefined });
    const linked = output('legacy-linked', [element('copy', { originId: 'headline' })], { contentLinkGroup: undefined });
    const independent = output('legacy-independent', [element('other', { originId: 'other' })], { contentLinkGroup: undefined });
    const result = findMissingLinkedElements(doc([primary, linked, independent]));
    expect(result.findings).toEqual([
      expect.objectContaining({ outputIndex: 1, originId: 'qr' }),
    ]);
  });

  it('marks originless primary elements unassessed without treating them as missing', () => {
    const primary = output('primary', [element('known'), element('unknown', { originId: undefined })]);
    const target = output('target', [element('copy', { originId: 'known' })]);
    const result = analyzeImageFormatConsistency(doc([primary, target]));
    expect(result.missingLinkedElements).toEqual([]);
    expect(result.unassessed).toEqual([{
      code: 'missing-origin-links', outputIndex: 1, elementIds: ['unknown'],
    }]);
  });
});
