import { serializeComposerMedia } from '@postmill-ai/frontend/components/composer/media';

interface ComposerValue {
  content?: string;
  delay?: number;
  media?: any[];
}

interface ComposerInternal {
  integration: { id: string };
  integrationValue: ComposerValue[];
}

interface ComposerChannel {
  id: string;
  settings?: any;
}

export interface ComposerDirtyState {
  global: ComposerValue[];
  internal: ComposerInternal[];
  channels: ComposerChannel[];
  date: number | null;
  repeater?: number;
  tags: { label: string; value: string }[];
  color: string | null;
  shortLink: boolean | null;
  brandId?: string | null;
  campaignId?: string | null;
}

const normalizeValues = (values: ComposerValue[]) =>
  (values || []).map((value) => ({
    content: value.content || '',
    delay: value.delay || 0,
    media: (value.media || []).map(serializeComposerMedia),
  }));

const normalizeForComparison = (value: any): any => {
  if (Array.isArray(value)) {
    return value.map(normalizeForComparison);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .filter((key) => value[key] !== undefined)
        .map((key) => [key, normalizeForComparison(value[key])])
    );
  }
  return value;
};

export const createComposerDirtySnapshot = (state: ComposerDirtyState) =>
  JSON.stringify(
    normalizeForComparison({
      global: normalizeValues(state.global),
      internal: state.internal
        .map((item) => ({
          id: item.integration.id,
          values: normalizeValues(item.integrationValue),
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
      channels: state.channels
        .map((channel) => ({
          id: channel.id,
          settings: channel.settings || {},
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
      date: state.date,
      repeater: state.repeater,
      tags: state.tags,
      color: state.color,
      shortLink: state.shortLink,
      brandId: state.brandId,
      campaignId: state.campaignId,
    })
  );

export const createEmptyComposerDirtySnapshot = (
  state: ComposerDirtyState
) =>
  createComposerDirtySnapshot({
    ...state,
    global: [{ content: '', delay: 0, media: [] }],
    internal: [],
  });

export const isComposerDirty = (
  baseline: string | null,
  current: string
) => baseline !== null && baseline !== current;
