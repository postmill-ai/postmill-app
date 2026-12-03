import { describe, expect, it } from 'vitest';
import { assertSupportedDesignerDocVersion, withLoopAnimationVersion } from './designer-doc.version';
import { DESIGNER_DOC_VERSION } from './designer-doc.limits';

describe('organization import DesignerDoc compatibility', () => {
  it('accepts supported document versions in object and serialized archive rows', () => {
    expect(() => assertSupportedDesignerDocVersion({ version: 13 })).not.toThrow();
    expect(() => assertSupportedDesignerDocVersion(JSON.stringify({ version: 14 }))).not.toThrow();
  });

  it('rejects newer archive documents with an actionable upgrade error', () => {
    for (const doc of [
      { version: DESIGNER_DOC_VERSION + 1 },
      JSON.stringify({ version: DESIGNER_DOC_VERSION + 1 }),
    ]) {
      expect(() => assertSupportedDesignerDocVersion(doc)).toThrow(
        `DesignerDoc v${DESIGNER_DOC_VERSION + 1} is newer than this deployment supports (v${DESIGNER_DOC_VERSION}). Upgrade Postmill before importing this archive.`
      );
    }
  });
});


describe('loop animation document version', () => {
  it('stamps v16 only when loop metadata is introduced', () => {
    const doc = { version: 15, mode: 'video', outputs: [] } as any;
    expect(withLoopAnimationVersion(doc, { keyframes: [] })).toBe(doc);
    expect(withLoopAnimationVersion(doc, {
      keyframes: [{
        tMs: 0,
        props: { x: 0 },
        animationPreset: { name: 'Pulse', category: 'emphasis', loop: true },
      }],
    }).version).toBe(16);
  });
});
