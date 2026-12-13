import type {
  DesignExportedFormat,
  DesignExportedFormatsResponse,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/design-exported-formats';
import { CHANNEL_PRESETS } from '@postmill-ai/nestjs-libraries/integrations/social/channel-presets';
import type { ComposerMedia } from '@postmill-ai/frontend/components/composer/media';

// Extends ComposerMedia so the store keeps #501's saved width/height.
export interface DesignMedia extends ComposerMedia {
  designFormat?: {
    designId: string;
    sourceFileId: string;
    outputId: string;
    formatId: string;
    name: string;
    width: number;
    height: number;
    manual: boolean;
  };
}

export interface DesignValueLike {
  id: string;
  media: DesignMedia[];
}

export interface DesignFormatMatch {
  format: DesignExportedFormat;
  manual: boolean;
}

const PROVIDER_ALIASES: Record<string, string> = {
  'instagram-standalone': 'instagram',
  'linkedin-page': 'linkedin',
};

export const normalizeDesignProvider = (identifier: string) =>
  PROVIDER_ALIASES[identifier] || identifier;

const PROVIDER_CATEGORY_OVERRIDES: Record<string, 'social' | 'story'> = {
  tiktok: 'story',
};

export const designProviderName = (identifier: string) => {
  const provider = normalizeDesignProvider(identifier);
  return {
    instagram: 'Instagram',
    facebook: 'Facebook',
    x: 'X (Twitter)',
    linkedin: 'LinkedIn',
    threads: 'Threads',
    tiktok: 'TikTok',
    youtube: 'YouTube',
    pinterest: 'Pinterest',
  }[provider] || provider;
};

export const hasDesignChannelPresets = (identifier: string) => {
  const provider = normalizeDesignProvider(identifier);
  return CHANNEL_PRESETS.some((preset) => preset.provider === provider);
};

export const designAttachmentKey = (valueId: string, sourceFileId: string) =>
  `${valueId}:${sourceFileId}`;

export const designSelectionKey = (attachmentKey: string, integrationId: string) =>
  `${attachmentKey}:${integrationId}`;

export const matchDesignFormat = (
  catalog: DesignExportedFormatsResponse,
  identifier: string,
  postType: string | undefined,
  manualOutputId?: string,
): DesignFormatMatch | null => {
  if (!catalog.design) return null;
  if (manualOutputId) {
    const manual = catalog.formats.find((format) => format.outputId === manualOutputId);
    return manual ? { format: manual, manual: true } : null;
  }

  const provider = normalizeDesignProvider(identifier);
  const category = PROVIDER_CATEGORY_OVERRIDES[provider] || (postType === 'story' ? 'story' : 'social');
  const eligible = catalog.formats.filter(
    (format) => format.provider === provider && format.category === category,
  );
  const source = eligible.find((format) => format.outputId === catalog.sourceOutputId);
  const format = source || eligible[0];
  return format ? { format, manual: false } : null;
};

export const applyDesignFormatMatches = <T extends DesignValueLike>(
  values: T[],
  catalogs: Record<string, DesignExportedFormatsResponse>,
  integrationId: string,
  identifier: string,
  postType: string | undefined,
  manualSelections: Record<string, string>,
): T[] => values.map((value) => {
  const seenDesignFiles = new Set<string>();
  const media = value.media.map((media) => {
    const attachmentKey = designAttachmentKey(value.id, media.id);
    const catalog = catalogs[attachmentKey];
    if (!catalog?.design) return media;
    const match = matchDesignFormat(
      catalog,
      identifier,
      postType,
      manualSelections[designSelectionKey(attachmentKey, integrationId)],
    );
    if (!match) return media;
    const { format } = match;
    return {
      ...media,
      id: format.file.id,
      path: format.file.path,
      alt: format.file.alt || media.alt,
      thumbnail: format.file.thumbnail || undefined,
      thumbnailTimestamp: format.file.thumbnailTimestamp ?? undefined,
      designFormat: {
        designId: catalog.design!.id,
        sourceFileId: catalog.sourceFileId,
        outputId: format.outputId,
        formatId: format.formatId,
        name: format.name,
        width: format.width,
        height: format.height,
        manual: match.manual,
      },
    };
  }).filter((media) => {
    if (!media.designFormat) return true;
    const key = `${media.designFormat.designId}:${media.id}`;
    if (seenDesignFiles.has(key)) return false;
    seenDesignFiles.add(key);
    return true;
  });
  return { ...value, media };
});
