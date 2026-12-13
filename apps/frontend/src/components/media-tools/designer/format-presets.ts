import {
  CHANNEL_PRESETS,
  type ChannelPreset,
} from '@postmill-ai/nestjs-libraries/integrations/social/channel-presets';

export type FormatMediaType = 'image' | 'video';

export interface FormatPresetGroup {
  key: string;
  label: string;
  provider: string | null;
  presets: ChannelPreset[];
}

const GROUP_DEFINITIONS: ReadonlyArray<{
  key: string;
  label: string;
  provider: string | null;
}> = [
  { key: 'instagram', label: 'Instagram', provider: 'instagram' },
  { key: 'facebook', label: 'Facebook', provider: 'facebook' },
  { key: 'x', label: 'X (Twitter)', provider: 'x' },
  { key: 'linkedin', label: 'LinkedIn', provider: 'linkedin' },
  { key: 'threads', label: 'Threads', provider: 'threads' },
  { key: 'tiktok', label: 'TikTok', provider: 'tiktok' },
  { key: 'youtube', label: 'YouTube', provider: 'youtube' },
  { key: 'pinterest', label: 'Pinterest', provider: 'pinterest' },
  { key: 'custom', label: 'Custom', provider: null },
  { key: 'other', label: 'Other formats', provider: null },
] as const;

export const formatMediaType = (preset: ChannelPreset): FormatMediaType =>
  preset.category === 'video' ? 'video' : 'image';

export const dedupeFormatPresets = (presets: readonly ChannelPreset[]): ChannelPreset[] => {
  const seen = new Set<string>();
  return presets.filter((preset) => {
    if (seen.has(preset.id)) return false;
    seen.add(preset.id);
    return true;
  });
};

export const groupFormatPresets = (
  presets: readonly ChannelPreset[] = CHANNEL_PRESETS,
): Record<FormatMediaType, FormatPresetGroup[]> => {
  const groups: Record<FormatMediaType, FormatPresetGroup[]> = { image: [], video: [] };
  const lookup = new Map<string, FormatPresetGroup>();

  for (const preset of dedupeFormatPresets(presets)) {
    const media = formatMediaType(preset);
    const definition = GROUP_DEFINITIONS.find((candidate) =>
      candidate.key === 'custom'
        ? preset.category === 'custom' || preset.id === 'custom-video'
        : candidate.key !== 'other' && candidate.provider === preset.provider,
    ) ?? GROUP_DEFINITIONS[GROUP_DEFINITIONS.length - 1];
    const lookupKey = `${media}:${definition.key}`;
    let group = lookup.get(lookupKey);
    if (!group) {
      group = { ...definition, presets: [] };
      lookup.set(lookupKey, group);
      groups[media].push(group);
    }
    group.presets.push(preset);
  }

  return groups;
};

export const sortFormatPresetsByPreference = (
  presets: readonly ChannelPreset[],
  preferredFormats: readonly string[],
): ChannelPreset[] => {
  const priority = new Map<string, number>();
  preferredFormats.forEach((id, index) => {
    if (!priority.has(id)) priority.set(id, index);
  });
  return dedupeFormatPresets(presets)
    .map((preset, index) => ({ preset, index }))
    .sort((a, b) => {
      const aPriority = priority.get(a.preset.id) ?? preferredFormats.length;
      const bPriority = priority.get(b.preset.id) ?? preferredFormats.length;
      return aPriority - bPriority || a.index - b.index;
    })
    .map(({ preset }) => preset);
};

export const preferredPresetIds = (
  preferredFormats: readonly string[],
  media: FormatMediaType,
  presets: readonly ChannelPreset[] = CHANNEL_PRESETS,
): string[] => {
  const byId = new Map(dedupeFormatPresets(presets).map((preset) => [preset.id, preset]));
  const seen = new Set<string>();
  return preferredFormats.filter((id) => {
    if (seen.has(id)) return false;
    seen.add(id);
    const preset = byId.get(id);
    return !!preset && formatMediaType(preset) === media;
  });
};

export const unknownPreferredFormatIds = (
  preferredFormats: readonly string[],
  presets: readonly ChannelPreset[] = CHANNEL_PRESETS,
): string[] => {
  const known = new Set(presets.map((preset) => preset.id));
  const seen = new Set<string>();
  return preferredFormats.filter((id) => {
    if (known.has(id) || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
};
