/**
 * Resolve fileId-only visual media to a renderable source.
 *
 * A clip/element keeps `src` and `fileId` independently optional in the
 * document schema: `fileId` is the File-row reference (retention keep-list,
 * poster extraction), while `src` is what every renderer actually loads.
 * A raw-JSON import can therefore carry a visible clip whose only media
 * reference is `fileId`. Preflight accepts `fileId` as proof of media, but
 * `drawImageOrVideoClip`/`preload` skip a clip with no `src` and
 * `collectCompositionMediaUrls`/`rewriteCompositionMedia` never look at
 * `fileId` — so the export silently renders a hole.
 *
 * The enqueue path is the last place that holds the organization id, so it
 * resolves those references through the owning File row (`File.path`, the same
 * value the server preview uses as an image `src`). Only loadable paths are
 * accepted — `isRenderableSrc` is the document's own `SrcSchema` URL contract.
 * A storage adapter with no public URL can persist a bare key or a root-relative
 * `/<key>` that the headless page cannot fetch; treating that as a resolve
 * would fail the render minutes later, so it is reported instead. The File row
 * must also be visual media (`image*`/`video*`): a document or audio File is not
 * a drawable source, and the frame renderer cannot decode one. An image
 * background is drawn with `loadImage`, so it additionally requires an `image*`
 * row: a `video*` row is a valid clip source but not a background, and
 * resolving it would make the renderer swallow a decode failure and export the
 * frame without the background. Unresolvable references are returned for the
 * caller to report — never silently dropped.
 *
 * Kept structural/pure so it can be reused by other render entries. Audio
 * tracks, hidden tracks and sticker clips with animation frames are left
 * alone: the renderer draws none of them from `src`.
 */

import { isRenderableSrc } from '../designer-doc/renderable-src';

const VISUAL_TRACK_TYPES = new Set(['video', 'image', 'sticker', 'raster']);

export interface UnresolvedCompositionFileSource {
  fileId: string;
  clipId?: string;
  trackId?: string;
  /** True for the output background rather than a clip. */
  background?: boolean;
}

export interface ResolvedCompositionFileSources {
  /** The resolved composition (the same reference when nothing changed). */
  composition: any;
  resolved: number;
  unresolved: UnresolvedCompositionFileSource[];
}

/** A File row's renderable source: `path` plus its stored media `type`. */
export interface CompositionFileSource {
  path: string;
  /** `File.type`: either a bare category (`video`) or a full MIME type. */
  type?: string | null;
}

type FileSourceResolver = (
  fileId: string
) => Promise<CompositionFileSource | null | undefined>;

type MediaKind = 'video' | 'image';

/** Map `File.type` to the clip's `mediaType` hint, or none for other media. */
function mediaTypeHint(type: string | null | undefined): MediaKind | undefined {
  const normalized = typeof type === 'string' ? type.trim().toLowerCase() : '';
  if (normalized.startsWith('video')) return 'video';
  if (normalized.startsWith('image')) return 'image';
  return undefined;
}

/** A media clip needs resolution when it is drawable but carries no `src`. */
function needsFileSource(
  trackType: string,
  clip: any
): clip is { fileId: string; id?: string; mediaType?: 'video' | 'image' } {
  if (!VISUAL_TRACK_TYPES.has(trackType)) return false;
  if (!clip || typeof clip !== 'object') return false;
  if (typeof clip.src === 'string' && clip.src.length > 0) return false;
  if (typeof clip.fileId !== 'string' || clip.fileId.length === 0) return false;
  // A sticker renders its frame sequence, not `src`.
  if (trackType === 'sticker' && Array.isArray(clip.frames) && clip.frames.length > 0) return false;
  return true;
}

export async function resolveCompositionFileSources(
  composition: any,
  resolveFile: FileSourceResolver
): Promise<ResolvedCompositionFileSources> {
  if (!composition || typeof composition !== 'object') {
    return { composition, resolved: 0, unresolved: [] };
  }

  const unresolved: UnresolvedCompositionFileSource[] = [];
  let resolved = 0;
  let changed = false;

  /**
   * A File row is a drawable source only when its path is loadable and its
   * type is visual. `kind` narrows that further: an image background is drawn
   * with `loadImage`, so a video row cannot back it.
   */
  const lookup = async (
    fileId: string,
    kind?: MediaKind
  ): Promise<CompositionFileSource | null> => {
    const file = await resolveFile(fileId);
    if (!file || typeof file.path !== 'string' || !isRenderableSrc(file.path)) return null;
    // A document/audio File row is not a drawable source: the frame renderer
    // can only decode image/video media, so resolving one would fail the render
    // late instead of reporting the reference here.
    const hint = mediaTypeHint(file.type);
    if (!hint) return null;
    if (kind && hint !== kind) return null;
    return file;
  };

  let background = composition.bg;
  if (
    background &&
    background.type === 'image' &&
    !(typeof background.src === 'string' && background.src.length > 0) &&
    typeof background.fileId === 'string' &&
    background.fileId.length > 0
  ) {
    // `loadImage` paints the background; a video File row would decode-fail
    // and be swallowed, so it is unresolved rather than injected as `src`.
    const file = await lookup(background.fileId, 'image');
    if (file) {
      background = { ...background, src: file.path };
      changed = true;
      resolved++;
    } else {
      unresolved.push({ fileId: background.fileId, background: true });
    }
  }

  const sourceTracks: any[] = Array.isArray(composition.tracks) ? composition.tracks : [];
  const tracks = await Promise.all(
    sourceTracks.map(async (track) => {
      if (!track || typeof track !== 'object') return track;
      // Hidden and audio tracks contribute no pixels to the rendered frame.
      if (track.hidden || track.type === 'audio' || !Array.isArray(track.clips)) return track;
      let trackChanged = false;
      const clips = await Promise.all(
        track.clips.map(async (clip: any) => {
          if (!needsFileSource(track.type, clip)) return clip;
          const file = await lookup(clip.fileId);
          if (file) {
            trackChanged = true;
            changed = true;
            resolved++;
            // The resolved `src` may be extensionless (generated videos), so
            // carry the File row's media category as the renderer's hint.
            const mediaType = clip.mediaType ?? mediaTypeHint(file.type);
            return {
              ...clip,
              src: file.path,
              ...(mediaType ? { mediaType } : {}),
            };
          }
          unresolved.push({ fileId: clip.fileId, clipId: clip.id, trackId: track.id });
          return clip;
        })
      );
      return trackChanged ? { ...track, clips } : track;
    })
  );

  if (!changed) return { composition, resolved, unresolved };

  return {
    composition: {
      ...composition,
      ...(background !== composition.bg ? { bg: background } : {}),
      ...(Array.isArray(composition.tracks) ? { tracks } : {}),
    },
    resolved,
    unresolved,
  };
}
