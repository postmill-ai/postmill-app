import { describe, it, expect } from 'vitest';
import { currentPageAfterReorder } from './designer-doc.pages';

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
