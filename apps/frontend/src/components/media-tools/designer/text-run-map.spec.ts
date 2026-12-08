import { describe, expect, it } from 'vitest';
import { alignEditorTexts, alignTexts, domToStoreOffset, storeToDomOffset } from './text-run-map';
import { serializedContentText } from './text-serialization';

describe('alignTexts', () => {
  it('splits identical texts into one shared prefix', () => {
    expect(alignTexts('abcd', 'abcd')).toEqual({
      prefix: 4,
      domSuffix: 4,
      storeSuffix: 4,
    });
  });

  it('splits an insertion in the DOM text', () => {
    // The user typed 'X' after 'ab': DOM 'abXcd', store 'abcd'.
    expect(alignTexts('abXcd', 'abcd')).toEqual({
      prefix: 2,
      domSuffix: 3,
      storeSuffix: 2,
    });
  });

  it('splits a deletion in the DOM text', () => {
    // The user deleted 'b': DOM 'acd', store 'abcd'.
    expect(alignTexts('acd', 'abcd')).toEqual({
      prefix: 1,
      domSuffix: 1,
      storeSuffix: 2,
    });
  });
});

describe('domToStoreOffset', () => {
  const insertion = alignTexts('abXcd', 'abcd');

  it('maps offsets before the insertion unchanged', () => {
    expect(domToStoreOffset(insertion, 1)).toBe(1);
  });

  it('maps offsets after the insertion past it', () => {
    // The selection of 'cd' in the DOM ([3, 5)) addresses 'cd' in the store
    // ([2, 4)) — the uncommitted 'X' is not in the store text.
    expect(domToStoreOffset(insertion, 3)).toBe(2);
    expect(domToStoreOffset(insertion, 5)).toBe(4);
  });

  it('clamps offsets inside the divergent middle to the shared prefix', () => {
    expect(domToStoreOffset(insertion, 2)).toBe(2);
  });

  it('aligns a typed div-block line using the shared serialized text', () => {
    // Chrome inserts one <div> per line on Enter. The serializer (and the
    // panel/overlay offset helpers) append a '\n' after each block, so the
    // DOM text is 'ab\ncd\n' even though the store still reads 'ab\ncd'
    // until blur. Counting only text nodes made the DOM text 'abcd' and
    // shifted the selection by the missing block newlines.
    const editor = document.createElement('div');
    editor.innerHTML = '<div>ab</div><div>cd</div>';
    expect(serializedContentText(editor)).toBe('ab\ncd\n');

    const align = alignEditorTexts(serializedContentText(editor), 'ab\ncd');
    // Selecting 'cd' in the DOM is offsets [3, 5) in serialized space.
    expect(domToStoreOffset(align, 3)).toBe(3);
    expect(domToStoreOffset(align, 5)).toBe(5);
  });

  it('ignores the final block newline when the typed line is uncommitted', () => {
    // The same Enter, but the store still reads 'abcd' (no newline) until
    // blur. The DOM's trailing block newline must not break the suffix match.
    const editor = document.createElement('div');
    editor.innerHTML = '<div>ab</div><div>cd</div>';
    const align = alignEditorTexts(serializedContentText(editor), 'abcd');
    // 'cd' is [3, 5) in the DOM's serialized text and [2, 4) in the store.
    expect(domToStoreOffset(align, 3)).toBe(2);
    expect(domToStoreOffset(align, 5)).toBe(4);
  });
});

describe('storeToDomOffset', () => {
  const insertion = alignTexts('abXcd', 'abcd');

  it('maps offsets before the insertion unchanged', () => {
    expect(storeToDomOffset(insertion, 1, true)).toBe(1);
    expect(storeToDomOffset(insertion, 1, false)).toBe(1);
  });

  it('maps range starts at a pure insertion past the inserted text', () => {
    // A range starting where the store has nothing yet (the typed 'X' sits
    // there) begins after the inserted character in the DOM.
    expect(storeToDomOffset(insertion, 2, true)).toBe(3);
  });

  it('maps range ends at a pure insertion before the inserted text', () => {
    expect(storeToDomOffset(insertion, 2, false)).toBe(2);
  });

  it('maps offsets after the insertion past it', () => {
    expect(storeToDomOffset(insertion, 4, false)).toBe(5);
  });

  it('maps offsets inside a non-empty store middle to the region start', () => {
    const deletion = alignTexts('acd', 'abcd');
    expect(storeToDomOffset(deletion, 2, true)).toBe(1);
    expect(storeToDomOffset(deletion, 2, false)).toBe(1);
  });
});
