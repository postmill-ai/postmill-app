import { describe, it, expect } from 'vitest';
import { DESIGNER_DOC_VERSION, migrateDoc } from './designer-doc.migrate';

/**
 * Loading a saved document. Anything `migrateDoc` forgets to copy across is
 * silently lost on the next open, which makes omissions here expensive.
 */
describe('doc-level symbols (v6)', () => {
  const doc = (over: Record<string, unknown> = {}) => ({
    version: 6,
    mode: 'image',
    outputs: [
      {
        id: 'o',
        formatId: 'square',
        name: 'S',
        width: 100,
        height: 100,
        background: '#fff',
        children: [],
      },
    ],
    ...over,
  });

  it('carries symbol definitions through a re-normalise', () => {
    // Dropping them here would lose every symbol instance on the next load.
    const symbols = [{ id: 's1', name: 'Logo', width: 10, height: 10, children: [] }];
    expect((migrateDoc(doc({ symbols })) as { symbols?: unknown }).symbols).toEqual(symbols);
  });

  it('adds no symbols key to a document that has none', () => {
    expect('symbols' in (migrateDoc(doc()) as object)).toBe(false);
  });

  it('ignores a symbols value that is not a list', () => {
    expect('symbols' in (migrateDoc(doc({ symbols: 'nope' })) as object)).toBe(false);
  });

  it('stamps a current-shape doc missing a version', () => {
    const { version, ...rest } = doc();
    expect(migrateDoc(rest).version).toBe(DESIGNER_DOC_VERSION);
  });
});

describe('video character references', () => {
  it('carries saved references through a re-normalise and omits malformed values', () => {
    const characterReferences = [{ fileId: 'file-1', src: '/uploads/hero.png', name: 'Hero' }];
    const raw = {
      version: 9,
      mode: 'video',
      outputs: [],
      characterReferences,
    };
    expect(migrateDoc(raw).characterReferences).toEqual(characterReferences);
    expect('characterReferences' in migrateDoc({ ...raw, characterReferences: 'nope' })).toBe(false);
  });
});

describe('optional-additive document fields', () => {
  it('stamps v14 when an older document carries textStroke', () => {
    const outputs = [{
      id: 'video',
      tracks: [{
        id: 'text',
        type: 'text',
        clips: [{ id: 'clip', textStroke: { color: '#000000', width: 2 } }],
      }],
    }];
    expect(migrateDoc({ version: 10, mode: 'video', outputs }).version).toBe(14);
    expect(migrateDoc({ version: 10, mode: 'video', outputs: [] }).version).toBe(10);
  });
});

describe('zero legacy support', () => {
  it('does not rewrite a legacy root shape — it passes through for the schema to reject', () => {
    const legacy = { version: 1, width: 1080, height: 1080, pages: [] };
    expect(migrateDoc(legacy)).toBe(legacy);
    expect(migrateDoc(undefined)).toBeUndefined();
    expect(migrateDoc(null)).toBeNull();
  });
});


describe('clamped Freeze Frame holds', () => {
  const src = 'https://example.com/video.mp4';
  const holdDoc = (over: { holdSpeed?: number; afterTrimInMs?: number; holdDurationMs?: number } = {}) => ({
    version: 18,
    mode: 'video',
    outputs: [
      {
        id: 'o',
        formatId: 'custom',
        name: 'Custom',
        width: 1080,
        height: 1920,
        fps: 30,
        durationMs: 6000,
        tracks: [
          {
            id: 'video',
            type: 'video',
            clips: [
              { id: 'before', startMs: 0, endMs: 2000, src, trimInMs: 0, speed: 1 },
              {
                id: 'hold',
                startMs: 2000,
                endMs: 2000 + (over.holdDurationMs ?? 2000),
                src,
                trimInMs: 2000,
                speed: over.holdSpeed ?? 0.1,
              },
              {
                id: 'after',
                startMs: 4000,
                endMs: 6000,
                src,
                trimInMs: over.afterTrimInMs ?? 2000,
                speed: 1,
              },
            ],
          },
        ],
      },
    ],
  });

  it('restores speed 0 on an identifiable hold that an old save clamped to 0.1', () => {
    const raw = holdDoc();
    const migrated = migrateDoc(raw);
    expect((migrated.outputs[0] as any).tracks[0].clips[1].speed).toBe(0);
    // Input hygiene must not mutate the caller's document.
    expect((raw.outputs[0] as any).tracks[0].clips[1].speed).toBe(0.1);
  });

  it('restores a hold split from a 2x, 0.5x or reversed clip', () => {
    for (const variant of [{ speed: 2 }, { speed: 0.5 }, { speed: 1, reverse: true }]) {
      const raw = {
        version: 18,
        mode: 'video',
        outputs: [
          {
            id: 'o',
            formatId: 'custom',
            name: 'Custom',
            width: 1080,
            height: 1920,
            fps: 30,
            durationMs: 8000,
            tracks: [
              {
                id: 'video',
                type: 'video',
                clips: [
                  { id: 'before', startMs: 0, endMs: 3000, src, trimInMs: 0, ...variant },
                  {
                    id: 'hold',
                    startMs: 3000,
                    endMs: 5000,
                    src,
                    trimInMs: 3000,
                    speed: 0.1,
                  },
                  { id: 'after', startMs: 5000, endMs: 8000, src, trimInMs: 3000, ...variant },
                ],
              },
            ],
          },
        ],
      };
      const migrated = migrateDoc(raw);
      expect((migrated.outputs[0] as any).tracks[0].clips[1].speed).toBe(0);
    }
  });

  it('is idempotent once the hold is already frozen', () => {
    const once = migrateDoc(holdDoc({ holdSpeed: 0 }));
    expect((once.outputs[0] as any).tracks[0].clips[1].speed).toBe(0);
    const twice = migrateDoc(once);
    expect((twice.outputs[0] as any).tracks[0].clips[1].speed).toBe(0);
  });

  it('leaves a genuine 0.1x clip alone when the split pattern does not match', () => {
    // Same timing, but the resumed segment does not start on the held frame —
    // this is a real slow-motion clip, not a Freeze Frame hold.
    const migrated = migrateDoc(holdDoc({ afterTrimInMs: 2400 }));
    expect((migrated.outputs[0] as any).tracks[0].clips[1].speed).toBe(0.1);
  });

  it('does not touch a different-duration slow-motion clip', () => {
    const migrated = migrateDoc(holdDoc({ holdDurationMs: 1500 }));
    expect((migrated.outputs[0] as any).tracks[0].clips[1].speed).toBe(0.1);
  });
});

describe('clip speed curves (v7, optional-additive)', () => {
  it('leaves a ramped clip untouched by load normalisation', () => {
    // migrateDoc only re-stamps the root; the outputs pass through by
    // reference, so a speedCurve must survive verbatim.
    const speedCurve = [
      { atMs: 0, speed: 1 },
      { atMs: 1000, speed: 3 },
    ];
    const raw = {
      version: 7,
      mode: 'video',
      outputs: [
        {
          id: 'o',
          formatId: 'square',
          name: 'S',
          width: 100,
          height: 100,
          fps: 30,
          durationMs: 5000,
          tracks: [
            { id: 't', type: 'video', clips: [{ id: 'c', startMs: 0, endMs: 4000, speedCurve }] },
          ],
        },
      ],
    };
    const migrated = migrateDoc(raw);
    expect((migrated.outputs[0] as any).tracks[0].clips[0].speedCurve).toEqual(speedCurve);
  });
});
