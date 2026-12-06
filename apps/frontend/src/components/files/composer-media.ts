import type { FileItem } from './file-manager';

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

export const composerMediaType = (
  path: string
): 'image' | 'video' | 'audio' => {
  const name = path.split(/[?#]/, 1)[0].split('/').pop() || '';
  const dot = name.lastIndexOf('.');
  const extension = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  if (['mp4', 'mov', 'webm', 'm4v'].includes(extension)) return 'video';
  if (['mp3', 'wav', 'ogg', 'm4a'].includes(extension)) return 'audio';
  return 'image';
};

export const composerMediaFile = (media: ComposerMediaItem): FileItem => ({
  id: media.id,
  name: media.path.split(/[?#]/)[0].split('/').pop() || media.path,
  originalName: null,
  path: media.path,
  thumbnail: media.thumbnail || null,
  alt: media.alt || null,
  thumbnailTimestamp: media.thumbnailTimestamp ?? null,
  fileSize: 0,
  type: composerMediaType(media.path),
  tags: null,
  description: null,
  folderId: null,
  createdAt: '',
  metadata: null,
});

export const composerMediaDropIndex = (
  container: HTMLElement,
  dragged: HTMLElement,
  related: HTMLElement,
  willInsertAfter = false
) => {
  const siblings = Array.from(
    container.querySelectorAll<HTMLElement>(':scope > [data-media-index]')
  ).filter((item) => item !== dragged);
  const relatedIndex = siblings.indexOf(related);
  return relatedIndex < 0 ? null : relatedIndex + (willInsertAfter ? 1 : 0);
};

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
