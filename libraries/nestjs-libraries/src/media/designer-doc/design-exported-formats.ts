import type { ChannelPreset } from '@postmill-ai/nestjs-libraries/integrations/social/channel-presets';

export interface DesignExportedMedia {
  id: string;
  path: string;
  alt?: string | null;
  thumbnail?: string | null;
  thumbnailTimestamp?: number | null;
}

export interface DesignExportedFormat {
  outputId: string;
  formatId: string;
  name: string;
  width: number;
  height: number;
  provider: string | null;
  category: ChannelPreset['category'];
  file: DesignExportedMedia;
}

export interface DesignExportedFormatsResponse {
  design: { id: string; name: string } | null;
  sourceFileId: string;
  sourceOutputId: string | null;
  formats: DesignExportedFormat[];
}

export interface DesignExportedFormatsBatchResponse {
  results: Record<string, DesignExportedFormatsResponse>;
}
