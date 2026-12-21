import { describe, it, expect, vi } from 'vitest';
import {
  applyKnockouts,
  knockoutRequests,
  MAX_KNOCKOUTS_PER_DESIGN,
} from './subject-knockout';
import type { DesignerElement } from '../../../media/designer-doc/designer-doc.schema';
import { collectDocFileIds } from '../../../media/designer-doc/doc-file-refs';
import type { DesignSlot } from '../../ai-designer.types';

const image = (id: string, over: Partial<DesignerElement> = {}): DesignerElement =>
  ({
    id,
    originId: id,
    type: 'image',
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    rotation: 0,
    opacity: 1,
    locked: false,
    hidden: false,
    src: 'https://example.test/photo.jpg',
    ...over,
  }) as DesignerElement;

const slot = (id: string, mask?: string): DesignSlot => ({ id, role: 'image', kind: 'image', mask });

const deps = (over: Partial<Parameters<typeof applyKnockouts>[1]> = {}) => ({
  removeBackground: vi.fn(async () => 'https://provider.test/cut.png'),
  importFromUrl: vi.fn(async () => ({ path: 'https://ours.test/cut.png', id: 'f-cut' })),
  warn: vi.fn(),
  ...over,
});

describe('knockoutRequests', () => {
  it('finds the image slots that asked for a cut-out', () => {
    // The recipe has been returning `knockout: true` since the design language
    // landed and nothing consumed it.
    const requests = knockoutRequests(
      [slot('hero', 'subject-knockout'), slot('other', 'circle')],
      [image('hero'), image('other')]
    );
    expect(requests.map((r) => r.slot.id)).toEqual(['hero']);
  });

  it('ignores a slot with no mask at all', () => {
    expect(knockoutRequests([slot('hero')], [image('hero')])).toEqual([]);
  });

  it('ignores a knockout whose image never resolved', () => {
    // A knockout with no source is not a degraded design, it is a wasted call.
    expect(
      knockoutRequests([slot('hero', 'subject-knockout')], [image('hero', { src: undefined })])
    ).toEqual([]);
  });

  it('ignores a knockout with no element at all', () => {
    expect(knockoutRequests([slot('ghost', 'subject-knockout')], [])).toEqual([]);
  });
});

describe('applyKnockouts', () => {
  const requests = () => knockoutRequests([slot('hero', 'subject-knockout')], [image('hero')]);

  it('replaces the source with the stored cut-out', async () => {
    const d = deps();
    const patches = await applyKnockouts(requests(), d, 'org-1');
    expect(patches.get('hero')).toMatchObject({
      src: 'https://ours.test/cut.png',
      fileId: 'f-cut',
    });
    expect(d.removeBackground).toHaveBeenCalledWith('https://example.test/photo.jpg', 'org-1');
  });

  it('routes a localhost stored cut-out through the org-aware import seam', async () => {
    const d = deps({
      removeBackground: vi.fn(async () => 'http://localhost:4200/uploads/org-1/cut.png'),
      importFromUrl: vi.fn(async () => ({
        path: 'http://localhost:4200/uploads/org-1/cut.png',
        id: 'stored-cut',
      })),
    });

    const patches = await applyKnockouts(requests(), d, 'org-1');

    expect(d.importFromUrl).toHaveBeenCalledWith(
      'http://localhost:4200/uploads/org-1/cut.png',
      'org-1',
    );
    expect(patches.get('hero')).toMatchObject({ fileId: 'stored-cut', fitMode: 'contain' });
  });

  it('switches to contain, since a cut-out no longer fills its box', async () => {
    // `cover` would crop the subject to fill a box the transparency vacated.
    const patches = await applyKnockouts(requests(), deps());
    expect(patches.get('hero')!.fitMode).toBe('contain');
  });

  it('makes the cut-out the filter source and keeps its file id paired with originalSrc', async () => {
    // `smartFilterSource` reads `originalSrc` first, so freezing the uncut
    // photo there makes every filter treatment render (and re-bake) the photo
    // the knockout replaced. The cut-out is the pre-filter source.
    const patches = await applyKnockouts(requests(), deps());
    expect(patches.get('hero')!.originalSrc).toBe('https://ours.test/cut.png');
    expect(patches.get('hero')!.originalFileId).toBe('f-cut');
  });

  it('overwrites a filter-frozen photo source with the cut-out and keeps the treatment', async () => {
    const treated = [image('hero', {
      fileId: 'f-orig',
      originalSrc: 'https://example.test/photo.jpg',
      originalFileId: 'f-orig',
      smartFilters: [{ id: 'sharpen' }],
    })];
    const patches = await applyKnockouts(
      knockoutRequests([slot('hero', 'subject-knockout')], treated),
      deps()
    );
    const patch = patches.get('hero')!;
    expect(patch.smartFilters).toBeUndefined();
    const merged = { ...treated[0], ...patch } as DesignerElement;
    expect(merged.smartFilters).toEqual([{ id: 'sharpen' }]);
    expect(merged.originalSrc).toBe('https://ours.test/cut.png');
    expect(merged.originalFileId).toBe('f-cut');
  });

  it('keeps every file the patched element refers to collectable for retention', async () => {
    const original = image('hero', {
      fileId: 'f-orig',
      originalSrc: 'https://example.test/photo.jpg',
      originalFileId: 'f-orig',
      maskSrc: 'https://ours.test/mask.png',
      maskFileId: 'f-mask',
    });
    const patches = await applyKnockouts(
      knockoutRequests([slot('hero', 'subject-knockout')], [original]),
      deps()
    );
    const patched = { ...original, ...patches.get('hero')! } as DesignerElement;
    expect(patched.originalSrc).toBe('https://ours.test/cut.png');
    expect(collectDocFileIds(patched)).toEqual(new Set(['f-cut', 'f-mask']));
  });

  it('brings the cut-out under our own storage', async () => {
    const d = deps();
    await applyKnockouts(requests(), d);
    expect(d.importFromUrl).toHaveBeenCalledWith('https://provider.test/cut.png', undefined);
  });

  it('falls back silently-but-logged when no provider answers', async () => {
    // The org may have no background-removal provider at all. A design with an
    // uncut photograph is the same design with less depth.
    const d = deps({ removeBackground: vi.fn(async () => undefined) });
    const patches = await applyKnockouts(requests(), d);
    expect(patches.size).toBe(0);
    expect(d.warn).toHaveBeenCalledWith(expect.stringContaining('unavailable'));
  });

  it('falls back when the cut-out cannot be stored', async () => {
    const d = deps({ importFromUrl: vi.fn(async () => undefined) });
    const patches = await applyKnockouts(requests(), d);
    expect(patches.size).toBe(0);
    expect(d.warn).toHaveBeenCalledWith(expect.stringContaining('could not be stored'));
  });

  it('falls back when the import has no file id', async () => {
    // A stored path without a File id would clear the original fileId and
    // leave the design referencing an untracked object.
    const d = deps({
      importFromUrl: vi.fn(async () => ({
        path: 'https://ours.test/cut.png',
      })) as any,
    });
    const patches = await applyKnockouts(requests(), d);
    expect(patches.size).toBe(0);
    expect(d.warn).toHaveBeenCalledWith(expect.stringContaining('could not be stored'));
  });

  it('never throws, whatever the provider does', async () => {
    // A design that threw is no design at all.
    const d = deps({
      removeBackground: vi.fn(async () => {
        throw new Error('budget exhausted');
      }),
    });
    await expect(applyKnockouts(requests(), d)).resolves.toBeInstanceOf(Map);
    expect(d.warn).toHaveBeenCalledWith(
      'Subject knockout failed for "hero" (kind=budget name=Error message=budget exhausted). Using the photograph as supplied.'
    );
  });

  it('pays for at most one knockout per design', async () => {
    // Each is a real provider call, and two cut-out subjects is a collage.
    const many = knockoutRequests(
      [slot('a', 'subject-knockout'), slot('b', 'subject-knockout')],
      [image('a'), image('b')]
    );
    const d = deps();
    await applyKnockouts(many, d);
    expect(d.removeBackground).toHaveBeenCalledTimes(MAX_KNOCKOUTS_PER_DESIGN);
  });

  it('does nothing when nothing asked', async () => {
    const d = deps();
    expect((await applyKnockouts([], d)).size).toBe(0);
    expect(d.removeBackground).not.toHaveBeenCalled();
  });
});
