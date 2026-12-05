export interface ComposerMediaItem {
  id: string;
  path: string;
  alt?: string;
  thumbnail?: string;
  thumbnailTimestamp?: number;
}

export const normalizeComposerMedia = (
  media: ComposerMediaItem
): ComposerMediaItem => ({
  id: media.id,
  path: media.path,
  alt: media.alt,
  thumbnail: media.thumbnail,
  thumbnailTimestamp: media.thumbnailTimestamp,
});

export const moveComposerMedia = (
  media: ComposerMediaItem[],
  from: number,
  to: number
): ComposerMediaItem[] => {
  if (
    from === to ||
    from < 0 ||
    to < 0 ||
    from >= media.length ||
    to >= media.length
  ) {
    return media;
  }
  const next = [...media];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
};
