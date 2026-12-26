import { describe, expect, it } from 'vitest';
import { buildBody, defaultsFor } from './studio-form-utils';
import { COMPACT_STUDIO_REGISTRY, hasCompactStudio } from './compact-registry';

describe('hasCompactStudio', () => {
  it('retains HeyGen for avatar dialogs and excludes it from ordinary video', () => {
    expect(hasCompactStudio('heygen', 'avatar')).toBe(true);
    expect(hasCompactStudio('heygen', 'video')).toBe(false);
    expect(hasCompactStudio('heygen')).toBe(false);
  });
});

describe('BeatAPI studio', () => {
  it('exposes stills and clips without advertising standalone audio or avatars', () => {
    expect(hasCompactStudio('beatapi', 'image')).toBe(true);
    expect(hasCompactStudio('beatapi', 'video')).toBe(true);
    expect(hasCompactStudio('beatapi', 'audio')).toBe(false);
    expect(hasCompactStudio('beatapi', 'avatar')).toBe(false);
  });

  it('submits a library file ID separately from the video settings', () => {
    const [image, video, guided] = COMPACT_STUDIO_REGISTRY.beatapi.tabs.map(({ tab }) => tab);
    expect(buildBody(image, defaultsFor(image))).toMatchObject({
      operation: 'image',
      model: 'muse-image-2',
      input: { aspect_ratio: 'auto' },
    });
    expect(buildBody(video, defaultsFor(video))).toMatchObject({
      operation: 'video',
      model: 'muse-video-2',
      input: { duration: 10, generate_audio: true, aspect_ratio: '16:9' },
    });
    expect(guided.fields).toContainEqual(
      expect.objectContaining({
        type: 'media',
        name: 'reference_image',
        required: true,
        accept: 'image',
      }),
    );
    expect(
      buildBody(guided, {
        ...defaultsFor(guided),
        prompt: 'Animate @Image1',
        generate_audio: false,
        reference_image: { fileId: 'file-1', url: 'https://example.org/preview.png' },
      }),
    ).toEqual({
      operation: 'video',
      model: 'muse-video-2',
      mediaInputs: { reference_image: 'file-1' },
      input: { prompt: 'Animate @Image1', duration: 10, aspect_ratio: '16:9', generate_audio: false },
    });
  });
});
