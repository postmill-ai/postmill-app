export interface MediaDimensions {
  width?: number;
  height?: number;
}

export interface ComposerMedia extends MediaDimensions {
  id: string;
  path: string;
  alt?: string;
  thumbnail?: string;
  thumbnailTimestamp?: number;
}

export const hasValidMediaDimensions = (
  media: MediaDimensions
): media is Required<MediaDimensions> =>
  typeof media.width === 'number' &&
  Number.isFinite(media.width) &&
  media.width > 0 &&
  typeof media.height === 'number' &&
  Number.isFinite(media.height) &&
  media.height > 0;

export const getValidMediaDimensions = (
  media: MediaDimensions
): MediaDimensions =>
  hasValidMediaDimensions(media)
    ? { width: media.width, height: media.height }
    : {};

export const serializeComposerMedia = (
  media: ComposerMedia
): ComposerMedia => ({
  id: media.id,
  path: media.path,
  alt: media.alt,
  thumbnail: media.thumbnail,
  thumbnailTimestamp: media.thumbnailTimestamp,
  ...getValidMediaDimensions(media),
});
