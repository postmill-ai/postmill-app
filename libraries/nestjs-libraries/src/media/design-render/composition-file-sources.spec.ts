import { describe, it, expect, vi } from 'vitest';
import { resolveCompositionFileSources } from './composition-file-sources';

const video = (clips: any[], extra: Record<string, any> = {}) => ({
  id: 'out-1',
  width: 1080,
  height: 1920,
  durationMs: 5000,
  tracks: [{ id: 'track-1', type: 'image', clips }],
  ...extra,
});

const clip = (overrides: Record<string, any> = {}) => ({
  id: 'clip-1',
  startMs: 0,
  endMs: 5000,
  x: 0,
  y: 0,
  width: 1080,
  height: 1920,
  ...overrides,
});

describe('resolveCompositionFileSources', () => {
  it('resolves a fileId-only clip to the File row path and keeps the fileId', async () => {
    const resolver = vi.fn().mockResolvedValue({ path: '/uploads/org/clip.png', type: 'image/png' });
    const composition = video([clip({ fileId: 'file-1' })]);

    const result = await resolveCompositionFileSources(composition, resolver);

    expect(resolver).toHaveBeenCalledWith('file-1');
    expect(result.unresolved).toEqual([]);
    expect(result.resolved).toBe(1);
    expect(result.composition.tracks[0].clips[0]).toMatchObject({
      id: 'clip-1',
      fileId: 'file-1',
      src: '/uploads/org/clip.png',
    });
    // The caller's document is never mutated.
    expect(composition.tracks[0].clips[0]).not.toHaveProperty('src');
  });

  it('hints mediaType from the File row when the resolved source has no extension', async () => {
    const composition = {
      ...video([]),
      tracks: [{ id: 'track-video', type: 'video', clips: [clip({ fileId: 'file-1' })] }],
    };

    const result = await resolveCompositionFileSources(composition, async () => ({
      path: '/uploads/org/2026/abc123',
      type: 'video/mp4',
    }));

    expect(result.composition.tracks[0].clips[0]).toMatchObject({
      fileId: 'file-1',
      src: '/uploads/org/2026/abc123',
      mediaType: 'video',
    });
  });

  it('keeps an explicit clip mediaType over the File row type', async () => {
    const composition = video([clip({ fileId: 'file-1', mediaType: 'image' })]);

    const result = await resolveCompositionFileSources(composition, async () => ({
      path: '/uploads/org/2026/abc123',
      type: 'video/mp4',
    }));

    expect(result.composition.tracks[0].clips[0]).toMatchObject({
      src: '/uploads/org/2026/abc123',
      mediaType: 'image',
    });
  });

  it.each([
    ['a document', 'application/pdf'],
    ['an audio file', 'audio/mpeg'],
    ['an unknown type', 'application/octet-stream'],
  ])('treats %s File row as unresolved instead of drawing it', async (_label, type) => {
    const composition = {
      ...video([]),
      tracks: [{ id: 'track-image', type: 'image', clips: [clip({ id: 'clip-doc', fileId: 'file-1' })] }],
    };

    const result = await resolveCompositionFileSources(composition, async () => ({
      path: '/uploads/org/2026/abc123',
      type,
    }));

    expect(result.composition).toBe(composition);
    expect(result.resolved).toBe(0);
    expect(result.unresolved).toEqual([
      { fileId: 'file-1', clipId: 'clip-doc', trackId: 'track-image' },
    ]);
  });

  it.each([
    ['a document', 'application/pdf'],
    ['an audio file', 'audio/mpeg'],
  ])('reports a fileId-only background backed by %s as unresolved', async (_label, type) => {
    const composition = {
      ...video([]),
      bg: { type: 'image', fileId: 'bg-file' },
    };

    const result = await resolveCompositionFileSources(composition, async () => ({
      path: '/uploads/org/bg-file',
      type,
    }));

    expect(result.composition).toBe(composition);
    expect(result.unresolved).toEqual([{ fileId: 'bg-file', background: true }]);
  });

  it.each([
    ['a video file', 'video/mp4'],
    ['a bare video category', 'video'],
  ])(
    'reports a fileId-only image background backed by %s as unresolved',
    async (_label, type) => {
      const composition = {
        ...video([]),
        bg: { type: 'image', fileId: 'bg-file' },
      };

      const result = await resolveCompositionFileSources(composition, async () => ({
        path: '/uploads/org/bg-file',
        type,
      }));

      // An image background cannot draw a video: `loadImage` would fail and the
      // renderer would swallow it, exporting the frame without a background.
      expect(result.composition).toBe(composition);
      expect(result.resolved).toBe(0);
      expect(result.unresolved).toEqual([{ fileId: 'bg-file', background: true }]);
    },
  );

  it('still resolves a video File row for a video clip', async () => {
    const composition = {
      ...video([]),
      tracks: [{ id: 'track-video', type: 'video', clips: [clip({ fileId: 'file-1' })] }],
    };

    const result = await resolveCompositionFileSources(composition, async () => ({
      path: '/uploads/org/2026/clip',
      type: 'video/mp4',
    }));

    expect(result.resolved).toBe(1);
    expect(result.composition.tracks[0].clips[0]).toMatchObject({
      src: '/uploads/org/2026/clip',
      mediaType: 'video',
    });
  });

  it('resolves an absolute http(s) File path', async () => {
    const composition = video([clip({ fileId: 'file-1' })]);

    const result = await resolveCompositionFileSources(composition, async () => ({
      path: 'https://cdn.example.com/org/clip.png',
      type: 'image/png',
    }));

    expect(result.composition.tracks[0].clips[0].src).toBe(
      'https://cdn.example.com/org/clip.png',
    );
  });

  it.each([
    ['a bare storage key', 'org-1/2026/clip.mp4'],
    ['a root-relative non-uploads path', '/bucket/2026/clip.mp4'],
  ])('treats %s as unresolved instead of injecting it as a src', async (_label, path) => {
    const composition = video([clip({ id: 'clip-key', fileId: 'file-1' })]);

    const result = await resolveCompositionFileSources(composition, async () => ({
      path,
      type: 'video/mp4',
    }));

    expect(result.composition).toBe(composition);
    expect(result.resolved).toBe(0);
    expect(result.unresolved).toEqual([
      { fileId: 'file-1', clipId: 'clip-key', trackId: 'track-1' },
    ]);
  });

  it('reports a non-renderable image background path as unresolved', async () => {
    const composition = {
      ...video([]),
      bg: { type: 'image', fileId: 'bg-file' },
    };

    const result = await resolveCompositionFileSources(composition, async () => ({
      path: 'org-1/2026/bg.png',
      type: 'image/png',
    }));

    expect(result.composition).toBe(composition);
    expect(result.unresolved).toEqual([{ fileId: 'bg-file', background: true }]);
  });

  it('returns the same composition reference when every clip already has a src', async () => {
    const resolver = vi.fn();
    const composition = video([clip({ fileId: 'file-1', src: 'https://example.com/a.png' })]);

    const result = await resolveCompositionFileSources(composition, resolver);

    expect(resolver).not.toHaveBeenCalled();
    expect(result.composition).toBe(composition);
    expect(result.resolved).toBe(0);
    expect(result.unresolved).toEqual([]);
  });

  it('leaves sticker clips that render from their frames untouched', async () => {
    const resolver = vi.fn();
    const composition = {
      ...video([]),
      tracks: [
        {
          id: 'track-1',
          type: 'sticker',
          clips: [clip({ fileId: 'file-1', frames: [{ url: '/uploads/frame-1.png' }] })],
        },
      ],
    };

    const result = await resolveCompositionFileSources(composition, resolver);

    expect(resolver).not.toHaveBeenCalled();
    expect(result.composition).toBe(composition);
  });

  it('ignores hidden and audio tracks', async () => {
    const resolver = vi.fn();
    const composition = {
      ...video([]),
      tracks: [
        { id: 'hidden', type: 'image', hidden: true, clips: [clip({ fileId: 'file-1' })] },
        { id: 'audio', type: 'audio', clips: [clip({ fileId: 'file-2' })] },
      ],
    };

    const result = await resolveCompositionFileSources(composition, resolver);

    expect(resolver).not.toHaveBeenCalled();
    expect(result.unresolved).toEqual([]);
  });

  it('reports an unresolved clip by id instead of dropping it', async () => {
    const composition = video([clip({ id: 'clip-missing', fileId: 'file-404' })]);

    const result = await resolveCompositionFileSources(composition, async () => null);

    expect(result.resolved).toBe(0);
    expect(result.unresolved).toEqual([
      { fileId: 'file-404', clipId: 'clip-missing', trackId: 'track-1' },
    ]);
  });

  it('resolves a fileId-only image background', async () => {
    const composition = {
      ...video([]),
      bg: { type: 'image', fileId: 'bg-file' },
    };

    const result = await resolveCompositionFileSources(
      composition,
      async (fileId) => (fileId === 'bg-file' ? { path: '/uploads/org/bg.png', type: 'image/png' } : null),
    );

    expect(result.resolved).toBe(1);
    expect(result.composition.bg).toMatchObject({
      type: 'image',
      fileId: 'bg-file',
      src: '/uploads/org/bg.png',
    });
    expect(composition.bg).not.toHaveProperty('src');
  });

  it('reports an unresolved background', async () => {
    const composition = {
      ...video([]),
      bg: { type: 'image', fileId: 'bg-missing' },
    };

    const result = await resolveCompositionFileSources(composition, async () => undefined);

    expect(result.unresolved).toEqual([{ fileId: 'bg-missing', background: true }]);
  });

  it('resolves clips with an empty src as if they had none', async () => {
    const composition = video([clip({ fileId: 'file-1', src: '' })]);

    const result = await resolveCompositionFileSources(
      composition,
      async () => ({ path: '/uploads/org/clip.png', type: 'image/png' }),
    );

    expect(result.composition.tracks[0].clips[0].src).toBe('/uploads/org/clip.png');
  });
});
