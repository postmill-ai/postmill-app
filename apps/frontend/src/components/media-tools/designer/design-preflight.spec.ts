import { beforeEach, describe, expect, it, vi } from 'vitest';
import { analyzeDesignerPreflight as analyzeDesignerPreflightDocument, rotatedBox } from './design-preflight';
import { getContrastRatio } from './contrast';
import type { DesignerDoc } from './designer.store';
import { DESIGNER_DOC_VERSION } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.limits';

const { measureForElement, measureForRichText } = vi.hoisted(() => ({
  measureForElement: vi.fn(),
  measureForRichText: vi.fn(),
}));
vi.mock('./measure-text', () => ({ measureForElement, measureForRichText }));

const text = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  type: 'text' as const,
  text: 'Hello',
  x: 100,
  y: 100,
  width: 200,
  height: 100,
  rotation: 0,
  opacity: 1,
  locked: false,
  hidden: false,
  fontSize: 16,
  fill: '#000000',
  ...overrides,
});

const output = (children: any[], overrides: Record<string, unknown> = {}) => ({
  id: 'out-1',
  formatId: 'custom',
  name: 'Poster',
  width: 1000,
  height: 1000,
  background: '#ffffff',
  children,
  ...overrides,
});

const doc = (outputs: any[]) => ({ mode: 'image' as const, outputs });
const analyzeDesignerPreflight = (
  fixture: Omit<DesignerDoc, 'version'>,
  selections: Parameters<typeof analyzeDesignerPreflightDocument>[1]
) => analyzeDesignerPreflightDocument({ ...fixture, version: DESIGNER_DOC_VERSION }, selections);
const analyze = (fixture: Omit<DesignerDoc, 'version'>, pages = [0]) =>
  analyzeDesignerPreflight(fixture, [{ outputIndex: 0, pages }]);

describe('getContrastRatio', () => {
  it('computes WCAG contrast and rejects unsupported colors', () => {
    expect(getContrastRatio('#000000', '#ffffff')).toBe(21);
    expect(getContrastRatio('#777777', '#ffffff')).toBeCloseTo(4.478, 2);
    expect(getContrastRatio('red', '#ffffff')).toBeNull();
  });
});

describe('analyzeDesignerPreflight', () => {
  beforeEach(() => {
    measureForElement.mockReset();
    measureForRichText.mockReset();
    measureForElement.mockImplementation(() => (value: string, size: number) => value.length * size * 0.5);
    measureForRichText.mockImplementation(() =>
      (value: string, run: { fontSize: number }) => value.length * run.fontSize * 0.5
    );
  });

  it('accepts readable flat text on a solid background', () => {
    const result = analyze(doc([output([text('one')])]));
    expect(result.findings).toEqual([]);
    expect(result.unassessed.contrast).toBe(0);
  });

  it('warns for low contrast with its element target', () => {
    const result = analyze(doc([output([text('one', { fill: '#777777' })])]));
    expect(result.findings).toEqual([
      expect.objectContaining({ rule: 'low-contrast', elementId: 'one', outputIndex: 0, pageNumber: 0 }),
    ]);
    expect(result.findings[0].vars.ratio).toBe('4.5');
  });

  it('marks an obscured or image background as unassessed instead of guessing', () => {
    const shape = {
      id: 'backdrop', type: 'shape', shape: 'rect', x: 0, y: 0, width: 300, height: 300,
      rotation: 0, opacity: 1, hidden: false, locked: false, fill: '#ffffff',
      fillGradient: { stops: [{ offset: 0, color: '#ffffff' }, { offset: 1, color: '#000000' }] },
    };
    const result = analyze(doc([output([shape, text('one', { fill: '#777777' })], {
      bg: { type: 'image', src: '/uploads/photo.jpg' },
    })]));
    expect(result.findings).toEqual([]);
    expect(result.unassessed.contrast).toBe(1);
  });

  it('checks explicit unsafe zones and ignores hidden text', () => {
    const result = analyze(doc([output([
      text('hidden', { y: 1800, hidden: true }),
      text('visible', { y: 1800 }),
    ], { formatId: 'ig-story', height: 1920 })]));
    expect(result.findings).toEqual([
      expect.objectContaining({ rule: 'safe-zone', elementId: 'visible' }),
    ]);
    expect(result.findings[0].vars.zone).toBe('CTA Bar');
  });

  it('checks scaled unsafe zones on an enlarged Story', () => {
    const result = analyze(doc([output([
      text('covered', { y: 3500 }),
    ], { formatId: 'ig-story', width: 2118, height: 3763 })]));

    expect(result.findings).toEqual([
      expect.objectContaining({ rule: 'safe-zone', elementId: 'covered' }),
    ]);
    expect(result.findings[0].vars.zone).toBe('CTA Bar');
  });

  it('checks the Reel action rail', () => {
    const result = analyze(doc([output([
      text('covered', { x: 920, y: 1000, width: 100, height: 80 }),
    ], { formatId: 'ig-reel', width: 1080, height: 1920 })]));

    expect(result.findings).toEqual([
      expect.objectContaining({ rule: 'safe-zone', elementId: 'covered' }),
    ]);
    expect(result.findings[0].vars.zone).toBe('Action Rail');
  });

  it('does not enforce canvas-only Instagram Post feed guides in preflight', () => {
    const result = analyze(doc([output([
      text('badge', { x: 64, y: 56 }),
    ], { formatId: 'ig-post', width: 1080, height: 1080 })]));

    expect(result.findings).toEqual([]);
  });

  it('uses the generic title-safe fallback for a guide-only feed format', () => {
    const result = analyze(doc([output([
      text('outside', { x: 64, y: 10 }),
    ], { formatId: 'ig-post', width: 1080, height: 1080 })]));

    expect(result.findings).toEqual([
      expect.objectContaining({ rule: 'safe-zone', elementId: 'outside' }),
    ]);
    expect(result.findings[0].vars.zone).toBe('Title Safe (5%)');
  });

  it('continues to enforce real Story overlays in preflight', () => {
    const result = analyze(doc([output([
      text('covered', { y: 20 }),
    ], { formatId: 'ig-story', width: 1080, height: 1920 })]));

    expect(result.findings).toEqual([
      expect.objectContaining({ rule: 'safe-zone', elementId: 'covered' }),
    ]);
    expect(result.findings[0].vars.zone).toBe('Top UI');
  });

  it('retains the generic edge warning for a margin-preserving YouTube format', () => {
    const result = analyze(doc([output([
      text('edge', { x: 4, y: 300, width: 100, height: 30 }),
    ], { formatId: 'yt-thumbnail', width: 1280, height: 720 })]));

    expect(result.findings).toEqual([
      expect.objectContaining({ rule: 'safe-zone', elementId: 'edge' }),
    ]);
    expect(result.findings[0].vars.zone).toBe('Title Safe (5%)');
  });

  it('does not warn for YouTube text inside both the generic and platform zones', () => {
    const result = analyze(doc([output([
      text('safe', { x: 100, y: 300, width: 100, height: 30 }),
    ], { formatId: 'yt-thumbnail', width: 1280, height: 720 })]));

    expect(result.findings).toEqual([]);
  });

  it('still checks YouTube text against the timestamp obstruction', () => {
    const result = analyze(doc([output([
      text('covered', { x: 1080, y: 650, width: 100, height: 30 }),
    ], { formatId: 'yt-thumbnail', width: 1280, height: 720 })]));

    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: 'safe-zone', elementId: 'covered' }),
    ]));
    expect(result.findings.map((finding) => finding.vars.zone)).toContain('Duration Timestamp');
  });

  it('does not add a generic edge warning to an existing Story preset', () => {
    const result = analyze(doc([output([
      text('edge', { x: 4, y: 900, width: 100, height: 30 }),
    ], { formatId: 'ig-story', width: 1080, height: 1920 })]));

    expect(result.findings).toEqual([]);
  });

  it('uses the generic title-safe area for custom dimensions', () => {
    const result = analyze(doc([output([text('one', { x: 0, y: 0 })])]));
    expect(result.findings).toEqual([
      expect.objectContaining({ rule: 'safe-zone', elementId: 'one' }),
    ]);
  });

  it('assesses rotated text bounds instead of marking geometry unassessed', () => {
    const result = analyze(doc([output([text('one', { rotation: 20 })])]));
    expect(result.unassessed.geometry).toBe(0);
    expect(result.findings).toEqual([]);
  });

  it('rotates line bounds around the element origin', () => {
    expect(rotatedBox({
      x: 550, y: 500, width: 100, height: 200, pivotX: 500, pivotY: 500,
    }, 90)).toEqual({ x: 300, y: 550, width: 200, height: 100 });
  });

  it('assesses contrast against a solid backdrop and keeps complex backdrops targeted', () => {
    const solid = {
      id: 'backdrop', type: 'shape', shape: 'rect', x: 0, y: 0, width: 300, height: 300,
      rotation: 0, opacity: 1, hidden: false, locked: false, fill: '#ffffff',
    };
    const assessed = analyze(doc([output([solid, text('one', { fill: '#777777' })])]));
    expect(assessed.findings).toEqual([
      expect.objectContaining({ rule: 'low-contrast', elementId: 'one' }),
    ]);
    expect(assessed.unassessed.contrast).toBe(0);

    const complex = { ...solid, fillGradient: { stops: [] as never[] } };
    const unassessed = analyze(doc([output([complex, text('one')])]));
    expect(unassessed.unassessedItems).toEqual([
      expect.objectContaining({
        key: 'designer_preflight_unassessed_contrast_image',
        elementId: 'one',
        outputIndex: 0,
        pageNumber: 0,
      }),
    ]);
  });

  it('keeps partially transparent backdrops unassessed instead of treating them as solid', () => {
    const translucent = {
      id: 'backdrop', type: 'shape', shape: 'rect', x: 0, y: 0, width: 300, height: 300,
      rotation: 0, opacity: 0.5, hidden: false, locked: false, fill: '#ffffff',
    };
    const result = analyze(doc([output([translucent, text('one')])]));
    expect(result.findings).toEqual([]);
    expect(result.unassessed.contrast).toBe(1);
    expect(result.unassessedItems?.[0].key).toBe('designer_preflight_unassessed_contrast_image');
  });

  it('flags structurally missing static media', () => {
    const image = {
      id: 'image-1', type: 'image', x: 0, y: 0, width: 100, height: 100,
      rotation: 0, opacity: 1, hidden: false, locked: false,
    };
    const result = analyze(doc([output([image], {
      bg: { type: 'image', src: undefined },
    })]));
    expect(result.findings.map((finding) => finding.rule)).toEqual(['missing-media', 'missing-media']);
  });

  it('detects flat text that still overflows after fitting', () => {
    const result = analyze(doc([output([text('one', {
      text: 'x'.repeat(100), width: 100, height: 20, fontSize: 20,
    })])]));
    expect(result.findings).toEqual([
      expect.objectContaining({ rule: 'text-overflow', elementId: 'one' }),
    ]);
  });

  it('measures vertical text as projected grapheme lines instead of horizontal source', () => {
    const fitting = analyze(doc([output([text('v', {
      text: 'SALE NOW', textOrientation: 'vertical' as const, width: 24, height: 400, fontSize: 20,
    })])]));
    expect(fitting.findings).toEqual([]);

    const tooShort = analyze(doc([output([text('v', {
      text: 'SALE NOW', textOrientation: 'vertical' as const, width: 24, height: 40, fontSize: 20,
    })])]));
    expect(tooShort.findings).toEqual([
      expect.objectContaining({ rule: 'text-overflow', elementId: 'v' }),
    ]);
  });

  it('does not report auto-fit text that the shared layout can fit', () => {
    const result = analyze(doc([output([text('one', {
      text: 'x'.repeat(100), width: 100, height: 20, fontSize: 20,
      autoFit: true, autoFitMinFontSize: 1,
    })])]));
    expect(result.findings).toEqual([]);
  });

  it('uses rich-run auto-fit when assessing residual overflow', () => {
    const fitted = analyze(doc([output([text('rich', {
      text: '', richText: [{ text: 'x'.repeat(100), fontWeight: 700 }],
      width: 100, height: 20, fontSize: 20,
      autoFit: true, autoFitMinFontSize: 1,
    })])]));
    expect(fitted.findings).toEqual([]);

    const overflowing = analyze(doc([output([text('rich', {
      text: '', richText: [{ text: 'x'.repeat(100) }],
      width: 100, height: 20, fontSize: 20,
      autoFit: true, autoFitMinFontSize: 20,
    })])]));
    expect(overflowing.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: 'text-overflow', elementId: 'rich' }),
    ]));
  });

  it('marks unavailable text measurement as unassessed', () => {
    measureForElement.mockReturnValue(undefined);
    const result = analyze(doc([output([text('one')])]));
    expect(result.findings).toEqual([]);
    expect(result.unassessed.text).toBe(1);
    expect(result.unassessed.geometry).toBe(1);
  });

  it('uses measured static line extents instead of a full-width centered text box', () => {
    const result = analyze(doc([output([text('one', {
      x: 0, y: 0, width: 1000, height: 1000, align: 'center' as const, verticalAlign: 'middle' as const,
    })])]));
    expect(result.findings).toEqual([]);
    expect(result.unassessed.geometry).toBe(0);
  });

  it('uses measured video line extents instead of a full-width centered text box', () => {
    const fixture = {
      mode: 'video' as const,
      outputs: [{
        id: 'video-out', formatId: 'custom-video', name: 'Video', width: 1000, height: 1000,
        fps: 30, durationMs: 5000,
        tracks: [{ id: 'text-track', type: 'text' as const, clips: [{
          id: 'text-clip', startMs: 0, endMs: 5000, text: 'Hello', x: 0, y: 100, width: 1000, height: 1000,
          align: 'center' as const, fontSize: 16, fill: '#ffffff', opacity: 1,
        }] }],
      }],
    };
    const result = analyzeDesignerPreflight(fixture, [{ outputIndex: 0, pages: [0] }]);
    expect(result.findings).toEqual([]);
    expect(result.unassessed.geometry).toBe(0);
  });

  it('skips empty text instead of reporting it as unassessed', () => {
    const result = analyze(doc([output([text('empty', { text: '   ' })])]));
    expect(result.findings).toEqual([]);
    expect(result.unassessed).toEqual({ contrast: 0, text: 0, geometry: 0 });
  });

  it('audits only the selected pages', () => {
    const fixture = doc([output([text('page-one', { fill: '#777777' })], {
      pages: [{ id: 'page-two', children: [text('page-two', { fill: '#777777' })] }],
    })]);
    const result = analyze(fixture, [1]);
    expect(result.findings).toEqual([
      expect.objectContaining({ rule: 'low-contrast', elementId: 'page-two', pageNumber: 1 }),
    ]);
  });

  it('detects video text truncation and missing clip media', () => {
    const fixture = {
      mode: 'video' as const,
      outputs: [{
        id: 'video-out', formatId: 'custom-video', name: 'Video', width: 1000, height: 1000,
        fps: 30, durationMs: 5000,
        tracks: [
          { id: 'media-track', type: 'video' as const, clips: [{ id: 'media-clip', startMs: 0, endMs: 5000, opacity: 1 }] },
          { id: 'text-track', type: 'text' as const, clips: [{
            id: 'text-clip', startMs: 0, endMs: 5000, text: 'one two three four five six seven eight nine ten',
            x: 100, y: 100, width: 100, height: 20, fontSize: 10, fill: '#ffffff', opacity: 1,
          }] },
        ],
      }],
    };
    const result = analyzeDesignerPreflight(fixture, [{ outputIndex: 0, pages: [0] }]);
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: 'missing-media', clip: { trackId: 'media-track', clipId: 'media-clip' } }),
      expect.objectContaining({ rule: 'text-overflow', clip: { trackId: 'text-track', clipId: 'text-clip' } }),
    ]));
  });

  it('measures vertical video text as projected grapheme lines instead of horizontal source', () => {
    const fixture = (height: number) => ({
      mode: 'video' as const,
      outputs: [{
        id: 'video-out', formatId: 'custom-video', name: 'Video', width: 1000, height: 1000,
        fps: 30, durationMs: 5000,
        tracks: [{ id: 'text-track', type: 'text' as const, clips: [{
          id: 'text-clip', startMs: 0, endMs: 5000, text: 'ABCD', textOrientation: 'vertical' as const,
          x: 100, y: 100, width: 24, height, fontSize: 20, fill: '#ffffff', opacity: 1,
        }] }],
      }],
    });

    const fitting = analyzeDesignerPreflight(fixture(100), [{ outputIndex: 0, pages: [0] }]);
    expect(fitting.findings).toEqual([]);

    const tooShort = analyzeDesignerPreflight(fixture(50), [{ outputIndex: 0, pages: [0] }]);
    expect(tooShort.findings).toEqual([
      expect.objectContaining({
        rule: 'text-overflow', clip: { trackId: 'text-track', clipId: 'text-clip' },
      }),
    ]);
  });

  it('flags caption words that overflow instead of trusting generic token wrapping', () => {
    const word = 'supercalifragilistic';
    const fixture = {
      mode: 'video' as const,
      outputs: [{
        id: 'video-out', formatId: 'custom-video', name: 'Video', width: 1000, height: 1000,
        fps: 30, durationMs: 5000,
        tracks: [{ id: 'caption-track', type: 'caption' as const, clips: [{
          id: 'caption-clip', startMs: 0, endMs: 5000, text: word, words: [{ word, startMs: 0, endMs: 1000 }],
          x: 100, y: 100, width: 40, height: 200, fontSize: 10, fill: '#ffffff', opacity: 1,
        }] }],
      }],
    };
    const result = analyzeDesignerPreflight(fixture, [{ outputIndex: 0, pages: [0] }]);
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        rule: 'text-overflow',
        clip: { trackId: 'caption-track', clipId: 'caption-clip' },
      }),
    ]));
    expect(result.unassessed.text).toBe(0);
  });

  it('accepts caption words that fit the authored box', () => {
    const fixture = {
      mode: 'video' as const,
      outputs: [{
        id: 'video-out', formatId: 'custom-video', name: 'Video', width: 1000, height: 1000,
        fps: 30, durationMs: 5000,
        tracks: [{ id: 'caption-track', type: 'caption' as const, clips: [{
          id: 'caption-clip', startMs: 0, endMs: 5000, text: 'one two',
          words: [{ word: 'one', startMs: 0, endMs: 500 }, { word: 'two', startMs: 500, endMs: 1000 }],
          x: 500, y: 400, width: 100, height: 100, fontSize: 10, fill: '#ffffff', opacity: 1,
        }] }],
      }],
    };
    const result = analyzeDesignerPreflight(fixture, [{ outputIndex: 0, pages: [0] }]);
    expect(result.findings).toEqual([]);
    expect(result.unassessed.text).toBe(0);
  });

  it('skips an empty caption clip that paints nothing', () => {
    const fixture = {
      mode: 'video' as const,
      outputs: [{
        id: 'video-out', formatId: 'custom-video', name: 'Video', width: 1000, height: 1000,
        fps: 30, durationMs: 5000,
        tracks: [{ id: 'caption-track', type: 'caption' as const, clips: [{
          id: 'caption-clip', startMs: 0, endMs: 5000, text: '', words: [] as never[],
          x: 500, y: 400, width: 100, height: 100, fontSize: 10, fill: '#ffffff', opacity: 1,
        }] }],
      }],
    };
    const result = analyzeDesignerPreflight(fixture, [{ outputIndex: 0, pages: [0] }]);
    expect(result.findings).toEqual([]);
    expect(result.unassessed.text).toBe(0);
  });

  it('marks a caption without word timings unassessed instead of generically wrapping it', () => {
    const fixture = {
      mode: 'video' as const,
      outputs: [{
        id: 'video-out', formatId: 'custom-video', name: 'Video', width: 1000, height: 1000,
        fps: 30, durationMs: 5000,
        tracks: [{ id: 'caption-track', type: 'caption' as const, clips: [{
          id: 'caption-clip', startMs: 0, endMs: 5000, text: 'a very long caption without word timings',
          x: 500, y: 400, width: 40, height: 200, fontSize: 10, fill: '#ffffff', opacity: 1,
        }] }],
      }],
    };
    const result = analyzeDesignerPreflight(fixture, [{ outputIndex: 0, pages: [0] }]);
    expect(result.findings).toEqual([]);
    expect(result.unassessed.text).toBe(1);
  });

  it('measures a caption word at the size its active frame paints it', () => {
    const fixture = {
      mode: 'video' as const,
      outputs: [{
        id: 'video-out', formatId: 'custom-video', name: 'Video', width: 1000, height: 1000,
        fps: 30, durationMs: 5000,
        tracks: [{ id: 'caption-track', type: 'caption' as const, clips: [{
          id: 'caption-clip', startMs: 0, endMs: 5000, text: '123456789',
          words: [{ word: '123456789', startMs: 0, endMs: 1000 }],
          captionStyle: { preset: 'word-pop' as const },
          x: 500, y: 400, width: 50, height: 100, fontSize: 10, fill: '#ffffff', opacity: 1,
        }] }],
      }],
    };
    const result = analyzeDesignerPreflight(fixture, [{ outputIndex: 0, pages: [0] }]);
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: 'text-overflow' }),
    ]));
  });

  it('flags a word-pop word painted above the authored caption box', () => {
    const fixture = {
      mode: 'video' as const,
      outputs: [{
        id: 'video-out', formatId: 'custom-video', name: 'Video', width: 1000, height: 1000,
        fps: 30, durationMs: 5000,
        tracks: [{ id: 'caption-track', type: 'caption' as const, clips: [{
          id: 'caption-clip', startMs: 0, endMs: 5000, text: 'hello',
          words: [{ word: 'hello', startMs: 0, endMs: 1000 }],
          captionStyle: { preset: 'word-pop' as const },
          x: 500, y: 400, width: 300, height: 100, fontSize: 100, fill: '#ffffff', opacity: 1,
        }] }],
      }],
    };
    const result = analyzeDesignerPreflight(fixture, [{ outputIndex: 0, pages: [0] }]);
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        rule: 'text-overflow',
        clip: { trackId: 'caption-track', clipId: 'caption-clip' },
      }),
    ]));
  });

  it('uses caption stroke ink when checking text overlap', () => {
    const word = 'abcdefghijklmnopqrst';
    const fixture = {
      mode: 'video' as const,
      outputs: [{
        id: 'video-out', formatId: 'custom-video', name: 'Video', width: 1000, height: 1000,
        fps: 30, durationMs: 5000,
        tracks: [
          { id: 'text-track', type: 'text' as const, clips: [{
            id: 'text-clip', startMs: 0, endMs: 5000, text: 'B', x: 103, y: 100, width: 50, height: 50,
            fontSize: 10, fill: '#ffffff', opacity: 1,
          }] },
          { id: 'caption-track', type: 'caption' as const, clips: [{
            id: 'caption-clip', startMs: 0, endMs: 5000, text: word, words: [{ word, startMs: 0, endMs: 1000 }],
            x: 0, y: 100, width: 100, height: 100, fontSize: 10, fill: '#ffffff', opacity: 1,
            textStroke: { color: '#000000', width: 8 },
          }] },
        ],
      }],
    };
    const result = analyzeDesignerPreflight(fixture, [{ outputIndex: 0, pages: [0] }]);
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        rule: 'text-overlap',
        clip: { trackId: 'caption-track', clipId: 'caption-clip' },
      }),
    ]));
  });

  it('assesses a word that becomes active after an overlapping word ends', () => {
    // Bold Highlight widens the active word, and this transcript overlaps, so
    // the second word is only active once the first one's window ends.
    measureForElement.mockImplementation((element: { fontWeight?: number }) =>
      (value: string, size: number) =>
        value.length * size * ((element.fontWeight || 700) >= 900 ? 1 : 0.5)
    );
    const fixture = {
      mode: 'video' as const,
      outputs: [{
        id: 'video-out', formatId: 'custom-video', name: 'Video', width: 1000, height: 1000,
        fps: 30, durationMs: 5000,
        tracks: [{ id: 'caption-track', type: 'caption' as const, clips: [{
          id: 'caption-clip', startMs: 0, endMs: 5000, text: 'a bbbbbbbbbb',
          words: [
            { word: 'a', startMs: 0, endMs: 1000 },
            { word: 'bbbbbbbbbb', startMs: 500, endMs: 1500 },
          ],
          captionStyle: { preset: 'bold-highlight' as const },
          x: 100, y: 100, width: 500, height: 400, fontSize: 100, fill: '#ffffff', opacity: 1,
        }] }],
      }],
    };
    const result = analyzeDesignerPreflight(fixture, [{ outputIndex: 0, pages: [0] }]);
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        rule: 'text-overflow',
        clip: { trackId: 'caption-track', clipId: 'caption-clip' },
      }),
    ]));
  });

  it('skips hidden video tracks', () => {
    const fixture = {
      mode: 'video' as const,
      outputs: [{
        id: 'video-out', formatId: 'custom-video', name: 'Video', width: 1000, height: 1000,
        fps: 30, durationMs: 5000,
        tracks: [{ id: 'hidden-track', type: 'text' as const, hidden: true, clips: [{ id: 'text-clip', startMs: 0, endMs: 5000, text: 'Hidden', fill: '#777777' }] }],
      }],
    };
    const result = analyzeDesignerPreflight(fixture, [{ outputIndex: 0, pages: [0] }]);
    expect(result.findings).toEqual([]);
  });

  it('detects measured static text overlap and ignores disjoint or same-group text', () => {
    const overlapping = analyze(doc([output([text('one'), text('two', { text: 'Goodbye' })])]));
    expect(overlapping.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: 'text-overlap', elementId: 'two' }),
    ]));

    const disjoint = analyze(doc([output([text('one'), text('two', { y: 300 })])]));
    expect(disjoint.findings.filter((finding) => finding.rule === 'text-overlap')).toEqual([]);

    const sameGroup = analyze(doc([output([
      text('one', { groupId: 'label' }), text('two', { groupId: 'label' }),
    ])]));
    expect(sameGroup.findings.filter((finding) => finding.rule === 'text-overlap')).toEqual([]);
  });

  it('ignores identical static text used as a layered headline', () => {
    const layered = analyze(doc([output([
      text('headline'),
      text('shadow', { x: 110, y: 110, fill: '#777777' }),
    ])]));

    expect(layered.findings.filter((finding) => finding.rule === 'text-overlap')).toEqual([]);
  });

  it('detects measured video text overlap with its clip target', () => {
    const clip = (id: string, value = 'Hello') => ({
      id, text: value, x: 100, y: 100, width: 200, height: 100,
      fontSize: 16, fill: '#ffffff', opacity: 1, startMs: 0, endMs: 5000,
    });
    const fixture = {
      mode: 'video' as const,
      outputs: [{
        id: 'video-out', formatId: 'custom-video', name: 'Video', width: 1000, height: 1000,
        fps: 30, durationMs: 5000,
        tracks: [
          { id: 'track-one', type: 'text' as const, clips: [clip('clip-one')] },
          { id: 'track-two', type: 'text' as const, clips: [clip('clip-two', 'Goodbye')] },
        ],
      }],
    };
    const result = analyzeDesignerPreflight(fixture, [{ outputIndex: 0, pages: [0] }]);
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        rule: 'text-overlap', clip: { trackId: 'track-two', clipId: 'clip-two' },
      }),
    ]));

    const layered = structuredClone(fixture);
    layered.outputs[0].tracks[1].clips[0].text = 'Hello';
    const quiet = analyzeDesignerPreflight(layered, [{ outputIndex: 0, pages: [0] }]);
    expect(quiet.findings.filter((finding) => finding.rule === 'text-overlap')).toEqual([]);
  });

  it('ignores video text overlap when the clips never share a frame', () => {
    const clip = (id: string, value: string, startMs: number, endMs: number) => ({
      id, text: value, x: 100, y: 100, width: 200, height: 100,
      fontSize: 16, fill: '#ffffff', opacity: 1, startMs, endMs,
    });
    const fixture = {
      mode: 'video' as const,
      outputs: [{
        id: 'video-out', formatId: 'custom-video', name: 'Video', width: 1000, height: 1000,
        fps: 30, durationMs: 5000,
        tracks: [
          { id: 'track-one', type: 'text' as const, clips: [clip('clip-one', 'Hello', 0, 1000)] },
          { id: 'track-two', type: 'text' as const, clips: [clip('clip-two', 'Goodbye', 1000, 2000)] },
        ],
      }],
    };
    const sequential = analyzeDesignerPreflight(fixture, [{ outputIndex: 0, pages: [0] }]);
    expect(sequential.findings.filter((finding) => finding.rule === 'text-overlap')).toEqual([]);

    const concurrent = structuredClone(fixture);
    concurrent.outputs[0].tracks[1].clips[0].startMs = 500;
    const overlapping = analyzeDesignerPreflight(concurrent, [{ outputIndex: 0, pages: [0] }]);
    expect(overlapping.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        rule: 'text-overlap', clip: { trackId: 'track-two', clipId: 'clip-two' },
      }),
    ]));
  });

  it('ignores sequential and endpoint-touching video text at the same position', () => {
    const clip = (id: string, value: string, startMs: number, endMs: number) => ({
      id, text: value, x: 100, y: 100, width: 200, height: 100,
      fontSize: 16, fill: '#ffffff', opacity: 1, startMs, endMs,
    });
    const fixture = {
      mode: 'video' as const,
      outputs: [{
        id: 'video-out', formatId: 'custom-video', name: 'Video', width: 1000, height: 1000,
        fps: 30, durationMs: 12000,
        tracks: [
          { id: 'track-one', type: 'text' as const, clips: [clip('clip-one', 'Welcome', 0, 5000)] },
          { id: 'track-two', type: 'text' as const, clips: [clip('clip-two', 'Buy now', 5000, 10000)] },
          { id: 'track-three', type: 'caption' as const, clips: [clip('clip-three', 'Later', 11000, 12000)] },
        ],
      }],
    };

    const result = analyzeDesignerPreflight(fixture, [{ outputIndex: 0, pages: [0] }]);
    expect(result.findings.filter((finding) => finding.rule === 'text-overlap')).toEqual([]);
  });

  it('detects video text overlap during a freeze tail', () => {
    const clip = (id: string, value: string, startMs: number, endMs: number, freezeAtMs?: number) => ({
      id, text: value, x: 100, y: 100, width: 200, height: 100,
      fontSize: 16, fill: '#ffffff', opacity: 1, startMs, endMs, freezeAtMs,
    });
    const fixture = {
      mode: 'video' as const,
      outputs: [{
        id: 'video-out', formatId: 'custom-video', name: 'Video', width: 1000, height: 1000,
        fps: 30, durationMs: 10000,
        tracks: [
          { id: 'track-one', type: 'text' as const, clips: [clip('clip-one', 'Welcome', 0, 5000, 2000)] },
          { id: 'track-two', type: 'text' as const, clips: [clip('clip-two', 'Buy now', 5000, 10000)] },
        ],
      }],
    };

    const result = analyzeDesignerPreflight(fixture, [{ outputIndex: 0, pages: [0] }]);
    expect(result.findings.filter((finding) => finding.rule === 'text-overlap')).toEqual([
      expect.objectContaining({ clip: { trackId: 'track-two', clipId: 'clip-two' } }),
    ]);
  });

  it('detects video text overlap during a transition lead-in', () => {
    const fixture = {
      mode: 'video' as const,
      outputs: [{
        id: 'video-out', formatId: 'custom-video', name: 'Video', width: 1000, height: 1000,
        fps: 30, durationMs: 10000,
        tracks: [{
          id: 'track-one',
          type: 'text' as const,
          clips: [
            {
              id: 'clip-one', text: 'Welcome', x: 100, y: 100, width: 200, height: 100,
              fontSize: 16, fill: '#ffffff', opacity: 1, startMs: 0, endMs: 5000,
              transitionOut: { type: 'dissolve' as const, durationMs: 500 },
            },
            {
              id: 'clip-two', text: 'Buy now', x: 100, y: 100, width: 200, height: 100,
              fontSize: 16, fill: '#ffffff', opacity: 1, startMs: 5000, endMs: 10000,
              transitionIn: { type: 'dissolve' as const, durationMs: 500 },
            },
          ],
        }],
      }],
    };

    const result = analyzeDesignerPreflight(fixture, [{ outputIndex: 0, pages: [0] }]);
    expect(result.findings.filter((finding) => finding.rule === 'text-overlap')).toEqual([
      expect.objectContaining({ clip: { trackId: 'track-one', clipId: 'clip-two' } }),
    ]);
  });
});

describe('KAN-111 format consistency preflight', () => {
  beforeEach(() => {
    measureForElement.mockReset();
    measureForElement.mockImplementation(() => (value: string, size: number) => value.length * size * 0.5);
  });

  it('flags measured text extending beyond the canvas even when it fits its own box', () => {
    const result = analyze(doc([output([text('edge', { x: 990, width: 200 })])]));
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: 'text-overflow', elementId: 'edge' }),
    ]));
  });

  it('reports missing primary origins only for selected linked outputs', () => {
    const primary = output([
      text('headline', { originId: 'headline' }),
      { ...text('qr', { originId: 'qr' }), type: 'image', text: undefined, src: '/qr.png' },
    ], { id: 'primary', contentLinkGroup: 'linked' });
    const linked = output([
      text('headline-copy', { originId: 'headline' }),
    ], { id: 'linked', contentLinkGroup: 'linked' });
    const independent = output([], { id: 'independent', contentLinkGroup: 'independent' });
    const result = analyzeDesignerPreflight(doc([primary, linked, independent]), [
      { outputIndex: 0, pages: [0] },
      { outputIndex: 1, pages: [0] },
      { outputIndex: 2, pages: [0] },
    ]);
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        rule: 'missing-elements', outputIndex: 1, pageNumber: 0,
        key: 'designer_preflight_missing_linked_elements', vars: expect.objectContaining({ count: 1 }),
      }),
    ]));
    expect(result.findings.some((finding) => finding.rule === 'missing-elements' && finding.outputIndex === 2)).toBe(false);
  });
});
