import { CHANNEL_PRESETS } from '@postmill-ai/nestjs-libraries/integrations/social/channel-presets';
import {
  dedupeFormatPresets,
  formatMediaType,
  groupFormatPresets,
  preferredPresetIds,
  sortFormatPresetsByPreference,
  unknownPreferredFormatIds,
} from './format-presets';

describe('format preset presentation', () => {
  it('places every catalog preset exactly once in the appropriate media tab', () => {
    const groups = groupFormatPresets([...CHANNEL_PRESETS, CHANNEL_PRESETS[0]]);
    const grouped = [...groups.image, ...groups.video].flatMap((group) => group.presets);

    expect(grouped.map((preset) => preset.id).sort()).toEqual(CHANNEL_PRESETS.map((preset) => preset.id).sort());
    expect(new Set(grouped.map((preset) => preset.id)).size).toBe(grouped.length);
    for (const preset of grouped) {
      const expectedTab = preset.category === 'video' ? 'video' : 'image';
      expect(groups[expectedTab].some((group) => group.presets.includes(preset))).toBe(true);
    }
  });

  it('groups platform video presets with their platform and keeps generic formats separate', () => {
    const groups = groupFormatPresets();

    expect(groups.video.find((group) => group.key === 'instagram')?.presets.map((preset) => preset.id)).toEqual(['reel']);
    expect(groups.video.find((group) => group.key === 'tiktok')?.presets.map((preset) => preset.id)).toEqual(['tiktok-video']);
    expect(groups.video.find((group) => group.key === 'custom')?.presets.map((preset) => preset.id)).toEqual(['custom-video']);
    expect(groups.video.find((group) => group.key === 'other')?.presets.map((preset) => preset.id)).toEqual([
      'feed-video-1x1',
      'landscape-video',
    ]);
    expect(groups.image.find((group) => group.key === 'custom')?.presets.map((preset) => preset.id)).toEqual(['custom']);
  });

  it('labels the X format group with the current brand name', () => {
    const groups = groupFormatPresets();
    expect(groups.image.find((group) => group.key === 'x')?.label).toBe('X');
    expect([...groups.image, ...groups.video]
      .filter((group) => group.key === 'x')
      .every((group) => group.label === 'X')).toBe(true);
  });

  it('distinguishes same-named image and video presets by id and tab', () => {
    const groups = groupFormatPresets();
    const imageTikTok = groups.image.flatMap((group) => group.presets).find((preset) => preset.id === 'tiktok')!;
    const videoTikTok = groups.video.flatMap((group) => group.presets).find((preset) => preset.id === 'tiktok-video')!;

    expect(imageTikTok.name).toBe(videoTikTok.name);
    expect(formatMediaType(imageTikTok)).toBe('image');
    expect(formatMediaType(videoTikTok)).toBe('video');
  });

  it('deduplicates by first preset id without reordering the remaining catalog', () => {
    const [first, second] = CHANNEL_PRESETS;
    expect(dedupeFormatPresets([first, second, { ...first, name: 'Duplicate' }])).toEqual([first, second]);
  });

  it('sorts known preferences by their first saved position and keeps the remaining catalog stable', () => {
    const sorted = sortFormatPresetsByPreference(CHANNEL_PRESETS.slice(0, 4), [
      CHANNEL_PRESETS[2].id,
      'legacy-format',
      CHANNEL_PRESETS[0].id,
      CHANNEL_PRESETS[2].id,
    ]);

    expect(sorted.map((preset) => preset.id)).toEqual([
      CHANNEL_PRESETS[2].id,
      CHANNEL_PRESETS[0].id,
      CHANNEL_PRESETS[1].id,
      CHANNEL_PRESETS[3].id,
    ]);
  });

  it('selects known preferences in saved order for one media type only', () => {
    expect(preferredPresetIds(['tiktok-video', 'legacy-format', 'ig-story', 'ig-post', 'ig-story'], 'image')).toEqual([
      'ig-story',
      'ig-post',
    ]);
    expect(preferredPresetIds(['tiktok-video', 'legacy-format', 'ig-story'], 'video')).toEqual(['tiktok-video']);
  });

  it('returns unknown saved ids once without migrating them', () => {
    expect(unknownPreferredFormatIds(['legacy-format', 'ig-post', 'legacy-format', 'future-format'])).toEqual([
      'legacy-format',
      'future-format',
    ]);
  });
});
