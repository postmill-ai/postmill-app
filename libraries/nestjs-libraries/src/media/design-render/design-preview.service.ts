import { Injectable, Logger } from '@nestjs/common';
import { Readable } from 'stream';
import { DesignRenderService } from '@postmill-ai/nestjs-libraries/media/design-render/design-render.service';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import type { DesignerDoc } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.schema';
import type { RenderOptions } from './design-render.types';
import {
  docWithVideoPosters,
  VideoPosterMap,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/video-poster';
import { VideoThumbnailService } from '@postmill-ai/nestjs-libraries/media/video-thumbnail.service';
import { safeFetch } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';
import {
  extractVideoFrameInfoFromStream,
  VIDEO_FRAME_STREAM_MAX_BYTES,
} from '@postmill-ai/nestjs-libraries/media/video-frame';
import { PromiseLruCache } from './promise-lru';

const isImageFile = (type?: string | null) =>
  type === 'image' || !!type?.startsWith('image/');

/**
 * Server-side design preview rendering.
 *
 * Design/template thumbnails are normally client-side canvas snapshots — fine
 * for image docs, but a video doc snapshots an unpainted (black) stage. This
 * service renders output 0 / page 1 through the node-canvas renderer, going
 * through the t=0 poster projection (`designer-doc/video-poster`) for video
 * docs so no render container is needed.
 */
@Injectable()
export class DesignPreviewService {
  private readonly _logger = new Logger(DesignPreviewService.name);

  constructor(
    private readonly _designRenderService: DesignRenderService,
    private readonly _storageService: StorageService,
    private readonly _fileService: FileService,
    private readonly _videoThumbnailService: VideoThumbnailService,
  ) {}

  private readonly _remotePosterCache = new PromiseLruCache<string | null>(8);

  private async _remoteVideoPoster(src: string): Promise<string | null> {
    const poster = await this._remotePosterCache.get(src, async () => {
      if (!/^https?:\/\//i.test(src)) return null;
      try {
        const response = await safeFetch(src);
        if (!response.ok) return null;
        const declared = Number(response.headers.get('content-length'));
        if (declared > VIDEO_FRAME_STREAM_MAX_BYTES || !response.body) return null;
        const pathname = new URL(src).pathname;
        const ext = pathname.split('.').pop()?.replace(/[^a-z0-9]/gi, '') || 'mp4';
        const info = await extractVideoFrameInfoFromStream(
          Readable.fromWeb(response.body as never),
          ext,
        );
        return info.frame ? `data:image/jpeg;base64,${info.frame.toString('base64')}` : null;
      } catch {
        return null;
      }
    });
    if (!poster) this._remotePosterCache.delete(src);
    return poster;
  }

  /**
   * Resolve every poster required by output 0's visible t=0 video clips. A
   * missing thumbnail is self-healed through the File row's storage adapter;
   * unresolved media must fail rather than silently painting black.
   */
  private async _resolveVideoPosters(
    doc: DesignerDoc,
    orgId: string,
    outputIndex: number
  ): Promise<VideoPosterMap | undefined> {
    const output = doc.outputs?.[outputIndex];
    if (!output || !('tracks' in output)) return undefined;
    const fileIds = new Set<string>();
    const clipsBySrc: Array<{ id: string; src: string }> = [];
    for (const track of output.tracks) {
      if (track.hidden || track.type !== 'video') continue;
      for (const clip of track.clips) {
        if (!(clip.startMs <= 0 && clip.endMs > 0)) continue;
        if ((clip.opacity ?? 1) <= 0 || clip.width === 0 || clip.height === 0) continue;
        if (clip.fileId) fileIds.add(clip.fileId);
        else if (clip.src) clipsBySrc.push({ id: clip.id, src: clip.src });
      }
    }
    if (!fileIds.size && !clipsBySrc.length) return undefined;

    const posters = new Map<string, string>();
    if (fileIds.size) {
      const files = await this._fileService.getByIds(orgId, [...fileIds]);
      for (const file of files) {
        if (isImageFile(file.type)) posters.set(file.id, file.path);
        else if (file.thumbnail) posters.set(file.id, file.thumbnail);
      }
      for (const fileId of fileIds) {
        if (posters.has(fileId)) continue;
        const extracted = await this._videoThumbnailService.generateForFile(orgId, fileId);
        if (extracted) posters.set(fileId, extracted);
      }
    }

    for (const clip of clipsBySrc) {
      const file = await this._fileService.getFileByPath(orgId, clip.src);
      let thumb = file
        ? isImageFile(file.type)
          ? file.path
          : file.thumbnail ??
            (await this._videoThumbnailService.generateForFile(orgId, file.id))
        : null;
      if (!thumb) thumb = await this._remoteVideoPoster(clip.src);
      if (thumb) posters.set(clip.id, thumb);
    }
    return posters.size ? posters : undefined;
  }

  private _assertRequiredVideoAssets(doc: DesignerDoc, posters: VideoPosterMap | undefined, outputIndex: number): void {
    const output = doc.outputs?.[outputIndex];
    if (!output || !('tracks' in output)) return;
    for (const track of output.tracks) {
      if (track.hidden) continue;
      for (const clip of track.clips) {
        if (!(clip.startMs <= 0 && clip.endMs > 0)) continue;
        if ((clip.opacity ?? 1) <= 0 || clip.width === 0 || clip.height === 0) continue;
        if (track.type === 'video') {
          const poster = posters?.get(clip.id) ??
            (clip.fileId ? posters?.get(clip.fileId) : undefined);
          if (!poster) {
            throw new Error(`Required time-zero poster for clip ${clip.id} could not be resolved`);
          }
        } else if (
          (track.type === 'image' || track.type === 'sticker' || track.type === 'raster') &&
          !clip.src && !clip.frames?.[0]?.url && !clip.fileId
        ) {
          throw new Error(`Required time-zero asset for clip ${clip.id} could not be resolved`);
        }
      }
    }
  }

  private _withAudioOnlyPlaceholder(doc: DesignerDoc, source: DesignerDoc, outputIndex: number): DesignerDoc {
    const sourceOutput = source.outputs?.[outputIndex];
    const output = doc.outputs?.[outputIndex] as any;
    if (
      !sourceOutput ||
      !('tracks' in sourceOutput) ||
      !output ||
      !('children' in output) ||
      output.children.length ||
      !sourceOutput.tracks.some(
        (track) => track.type === 'audio' && !track.hidden && track.clips.length > 0
      )
    ) {
      return doc;
    }
    const { width, height } = output;
    const backdrop = {
      id: 'audio-only-backdrop', type: 'shape', shape: 'rect',
      x: Math.round(width * 0.12), y: Math.round(height * 0.38),
      width: Math.round(width * 0.76), height: Math.round(height * 0.24),
      rotation: 0, opacity: 1, locked: false, hidden: false,
      fill: '#171717', borderRadius: 24,
    };
    const label = {
      id: 'audio-only-label', type: 'text', text: 'Audio-only design',
      x: Math.round(width * 0.16), y: Math.round(height * 0.45),
      width: Math.round(width * 0.68), height: Math.round(height * 0.1),
      rotation: 0, opacity: 1, locked: false, hidden: false,
      fontFamily: 'Inter', fontSize: Math.round(Math.min(width, height) * 0.045),
      fontWeight: 600, fill: '#FFFFFF', align: 'center',
    };
    return {
      ...doc,
      outputs: doc.outputs.map((item, index) =>
        index === outputIndex ? { ...output, children: [backdrop, label] } : item
      ),
    };
  }

  /**
   * Render the preview PNG for a doc. Image docs render output 0 page 1 as-is;
   * video docs are projected to their poster (t=0 composed state) first, since
   * `renderPage` rejects video outputs.
   */
  async renderPreviewBuffer(
    doc: DesignerDoc,
    opts?: RenderOptions & { outputIndex?: number; pageNumber?: number }
  ): Promise<Buffer> {
    const outputIndex = opts?.outputIndex ?? 0;
    const pageNumber = opts?.pageNumber ?? 0;
    const isVideo =
      doc.mode === 'video' ||
      (doc.outputs ?? []).some((out) => 'tracks' in (out as object));
    if (!isVideo) {
      await this._designRenderService.assertVisualAssets(doc, outputIndex, opts, pageNumber);
      return this._designRenderService.renderPage(doc, outputIndex, opts, pageNumber);
    }
    const videoPosters = opts?.orgId
      ? await this._resolveVideoPosters(doc, opts.orgId, outputIndex)
      : undefined;
    this._assertRequiredVideoAssets(doc, videoPosters, outputIndex);
    const renderDoc = this._withAudioOnlyPlaceholder(
      docWithVideoPosters(doc, videoPosters),
      doc,
      outputIndex
    );
    await this._designRenderService.assertVisualAssets(renderDoc, outputIndex, opts, pageNumber);
    return this._designRenderService.renderPage(renderDoc, outputIndex, opts, pageNumber);
  }

  /**
   * Persist a rendered preview buffer as an internal `design-preview` File row
   * (kept out of the media-library listing) and return its id and storage path.
   * Mirrors the upload path the AI Designer saver and `/files/upload-simple`
   * use.
   */
  async savePreview(
    orgId: string,
    buffer: Buffer
  ): Promise<{ id: string; path: string }> {
    await this._storageService.assertWithinQuota(orgId, buffer.length);
    const adapter = await this._storageService.getLocalAdapterForOrg(orgId, true);
    const path = await adapter.writeBuffer(buffer, 'image/png');
    const fileName = `design-preview-${Date.now()}.png`;
    try {
      const file = await this._fileService.saveFile(
        orgId,
        fileName,
        path,
        fileName,
        undefined,
        buffer.length,
        { internal: 'design-preview' }
      );
      return { id: file.id, path: file.path };
    } catch (err) {
      // The stored object must not leak when the post-write save fails — same
      // delete-on-failure as files.controller's uploadSimple.
      try {
        await adapter.removeFile(path);
      } catch (cleanupErr) {
        this._logger.warn(
          `Could not remove orphaned preview object ${path}: ${(cleanupErr as Error)?.message}`
        );
      }
      throw err;
    }
  }

  /** Persist a preview and return only its File id (most callers' need). */
  async uploadPreview(orgId: string, buffer: Buffer): Promise<string> {
    return (await this.savePreview(orgId, buffer)).id;
  }
}
