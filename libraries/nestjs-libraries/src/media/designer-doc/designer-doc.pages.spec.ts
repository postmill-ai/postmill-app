import { describe, it, expect } from 'vitest';
import {
  currentPageAfterHistory,
  currentPageAfterReorder,
} from './designer-doc.pages';
import type {
  DesignerElement,
  DesignerOutput,
} from './designer-doc.schema';

/**
 * `movePage` splices the page out of the full [0..count) range and re-inserts
 * it at `to`. These cases pin which index keeps the same page selected, so the
 * Designer store never silently switches the edit target after a reorder.
 */
describe('currentPageAfterReorder', () => {
  it('leaves the selection untouched for a no-op or when the move misses it', () => {
    expect(currentPageAfterReorder(1, 1, 1)).toBe(1); // no-op
    expect(currentPageAfterReorder(0, 1, 2)).toBe(0); // move entirely after it
    expect(currentPageAfterReorder(2, 0, 1)).toBe(2); // move entirely before it
  });

  it('follows the moved page when it was current', () => {
    expect(currentPageAfterReorder(1, 1, 2)).toBe(2);
    expect(currentPageAfterReorder(2, 2, 0)).toBe(0);
    expect(currentPageAfterReorder(0, 0, 1)).toBe(1);
  });

  it('shifts a crossed page one slot the opposite way', () => {
    // Moving later (1 -> 3): pages 2 and 3 shift to 1 and 2.
    expect(currentPageAfterReorder(2, 1, 3)).toBe(1);
    expect(currentPageAfterReorder(3, 1, 3)).toBe(2);
    // Moving earlier (3 -> 1): pages 1 and 2 shift to 2 and 3.
    expect(currentPageAfterReorder(1, 3, 1)).toBe(2);
    expect(currentPageAfterReorder(2, 3, 1)).toBe(3);
  });
});

/**
 * Undo/redo swaps the live doc for a history snapshot. Reorders reuse the same
 * page objects (and extra-page ids), so the current page can be located in the
 * snapshot instead of keeping a stale index.
 */
describe('currentPageAfterHistory', () => {
  const element = (id: string) => [{ id }] as unknown as DesignerElement[];
  const base = element('base');
  const b = element('b');
  const c = element('c');
  const make = (
    children: DesignerElement[],
    extras: { id: string; children: DesignerElement[] }[]
  ): DesignerOutput =>
    ({
      id: 'output',
      formatId: 'custom',
      name: 'Test',
      width: 100,
      height: 100,
      background: '#ffffff',
      children,
      pages: extras,
    }) as DesignerOutput;

  // base, B, C with B selected, then B moved to the end (base, C, B).
  const before = make(base, [
    { id: 'b', children: b },
    { id: 'c', children: c },
  ]);
  const after = make(base, [
    { id: 'c', children: c },
    { id: 'b', children: b },
  ]);

  it('follows the edited extra page through undo and redo', () => {
    expect(currentPageAfterHistory(after, 2, before)).toBe(1);
    expect(currentPageAfterHistory(before, 1, after)).toBe(2);
  });

  it('follows the base page when a reorder moves it into the extras', () => {
    // base moved to the end (B, C, base); slot 1's id is freshly minted.
    const baseMoved = make(b, [
      { id: 'c', children: c },
      { id: 'fresh', children: base },
    ]);
    expect(currentPageAfterHistory(baseMoved, 2, before)).toBe(0);
    expect(currentPageAfterHistory(before, 0, baseMoved)).toBe(2);
  });

  it('falls back to clamping when the page no longer exists', () => {
    const removed = make(base, [{ id: 'b', children: b }]);
    expect(currentPageAfterHistory(before, 2, removed)).toBe(1);
    expect(currentPageAfterHistory(removed, 1, make(base, []))).toBe(0);
  });
});
