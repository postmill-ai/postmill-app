import { describe, expect, it } from 'vitest';
import type { DesignerElement } from '../designer.store';
import { selectedGroupOutlines, selectionGeometryTargets, selectionTargetGeometryPatches } from './group-selection';

const element = (id: string, patch: Partial<DesignerElement> = {}): DesignerElement => ({
  id,
  type: 'shape',
  shape: 'rect',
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

const children = [
  element('first-group', { type: 'group', shape: undefined, width: 0, height: 0 }),
  element('first', { parentId: 'first-group', x: 10, y: 20, width: 40, height: 30 }),
  element('second-group', { type: 'group', shape: undefined, width: 0, height: 0 }),
  element('second', { parentId: 'second-group', x: 100, y: 120, width: 50, height: 60 }),
  element('empty-group', { type: 'group', shape: undefined, width: 0, height: 0 }),
  element('ungrouped', { x: 200, y: 200 }),
];

describe('selectedGroupOutlines', () => {
  it('derives the selected group bounds without reading placeholder geometry', () => {
    expect(selectedGroupOutlines(children, ['first-group'])).toEqual([
      { groupId: 'first-group', x: 10, y: 20, width: 40, height: 30 },
    ]);
  });

  it('outlines the parent when a grouped member is selected', () => {
    expect(selectedGroupOutlines(children, ['second'])).toEqual([
      { groupId: 'second-group', x: 100, y: 120, width: 50, height: 60 },
    ]);
  });

  it('deduplicates members and supports multiple selected groups', () => {
    expect(selectedGroupOutlines(children, ['first', 'first-group', 'second-group'])).toEqual([
      { groupId: 'first-group', x: 10, y: 20, width: 40, height: 30 },
      { groupId: 'second-group', x: 100, y: 120, width: 50, height: 60 },
    ]);
  });

  it('omits empty groups, ungrouped layers, and empty selections', () => {
    expect(selectedGroupOutlines(children, ['empty-group', 'ungrouped', 'missing'])).toEqual([]);
    expect(selectedGroupOutlines(children, [])).toEqual([]);
  });
});


describe('selectionGeometryTargets', () => {
  it('uses derived group boxes and suppresses selected descendants', () => {
    expect(selectionGeometryTargets(children, ['first', 'first-group', 'second-group'])).toEqual([
      { id: 'first-group', type: 'group', x: 10, y: 20, width: 40, height: 30 },
      { id: 'second-group', type: 'group', x: 100, y: 120, width: 50, height: 60 },
    ]);
  });

  it('expands a group update into member patches without touching the container', () => {
    const [target] = selectionGeometryTargets(children, ['first-group']);
    expect(selectionTargetGeometryPatches(children, target, { x: 50 })).toEqual([
      { id: 'first', updates: { x: 50, y: 20, width: 40, height: 30 } },
    ]);
  });
});
