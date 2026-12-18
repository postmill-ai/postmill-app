import { Injectable, Logger } from '@nestjs/common';
import { StorageProviderType } from '@prisma/client';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import {
  extractVideoFrameInfo,
  extractVideoFrameInfoFromStream,
  VIDEO_FRAME_MAX_BYTES,
  VIDEO_FRAME_STREAM_MAX_BYTES,
} from '@postmill-ai/nestjs-libraries/media/video-frame';
import { fromBuffer } from '@postmill-ai/nestjs-libraries/upload/file-type.compat';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import { randomUUID } from 'crypto';
import {
  inngest,
  isInngestEnabled,
} from '@postmill-ai/nestjs-libraries/inngest/inngest.client';

/**
 * Video file thumbnails (`File.thumbnail`) — one JPEG frame per video, stored
 * next to the video in the same tenant storage. Three consumers:
 * - going forward: uploads (`/files/upload-*`) and provider-downloaded media
 *   jobs enqueue `media/video-thumbnail.generate` (fire-and-forget — never
 *   blocks the upload/completion response);
 * - on demand: the design preview renderer self-heals a missing thumbnail
 *   through the video File row's resolved storage adapter;
 * - backfill: the design preview maintenance sweep backfills the org first.
 *
 * Every method is fail-soft: undecodable video keeps a null thumbnail, while
 * mislabeled still images and audio-only media are reclassified. Failures are
 * never surfaced to the triggering flow.
 */

export const VIDEO_THUMBNAIL_EVENT = 'media/video-thumbnail.generate';

/** `File.type` holds a bare category ('video') or a legacy full MIME ('video/mp4'). */
const isVideoType = (type: string | null | undefined): boolean =>
  !!type && (type === 'video' || type.startsWith('video/'));

const extFromPath = (p: string): string => {
  const fileName = p.split('?')[0].split('#')[0].split('/').pop() || '';
  const match = /\.([a-z0-9]{2,5})$/i.exec(fileName);
  return match ? match[1].toLowerCase() : 'mp4';
};

export interface VideoThumbnailOutcome {
  thumbnail: string | null;
  reclassified?: { type: 'image' | 'audio'; mime: string };
}

@Injectable()
export class VideoThumbnailService {
  private readonly _logger = new Logger(VideoThumbnailService.name);

  constructor(
    private readonly _storageService: StorageService,
    private readonly _fileService: FileService
  ) {}

  /**
   * Fire-and-forget enqueue of thumbnail generation for a freshly stored
   * video File. Gated on Inngest being enabled (like every emitter); send
   * failures are logged, never thrown — the caller's response must not wait
   * on or fail with a thumbnail.
   */
  enqueueGenerate(orgId: string, fileId: string): void {
    if (!isInngestEnabled()) return;
    void inngest
      .send({
        name: VIDEO_THUMBNAIL_EVENT,
        data: { organizationId: orgId, fileId },
      })
      .catch((err) => {
        this._logger.warn(
          `Could not enqueue video thumbnail for file ${fileId}: ${(err as Error)?.message}`
        );
      });
  }

  /**
   * Generate + persist the thumbnail for one video File. Idempotent: a file
   * that already has a thumbnail returns it unchanged. `localOnly` remains
   * available for callers that explicitly cannot wait on a remote bucket;
   * design previews omit it and use the File row's resolved adapter. Returns
   * the thumbnail path, or null when none could be produced; never throws.
   */
  async generateForFile(
    orgId: string,
    fileId: string,
    opts?: { localOnly?: boolean; force?: boolean }
  ): Promise<string | null> {
    return (await this.generateOutcomeForFile(orgId, fileId, opts)).thumbnail;
  }

  async generateOutcomeForFile(
    orgId: string,
    fileId: string,
    opts?: { localOnly?: boolean; force?: boolean }
  ): Promise<VideoThumbnailOutcome> {
    let lock: { key: string; token: string } | undefined;
    try {
      const file = await this._fileService.getFileById(orgId, fileId);
      if (!file || !isVideoType(file.type)) return { thumbnail: null };
      if (file.thumbnail && !opts?.force) return { thumbnail: file.thumbnail };
      if (file.fileSize > VIDEO_FRAME_STREAM_MAX_BYTES) return { thumbnail: null };

      // File provenance, not folder ancestry: a folder can be detached from
      // its mount while the video bytes stay on the original backend.
      const { adapter } = await this._storageService.resolveAdapterForFile(
        file,
        orgId
      );
      if (opts?.localOnly && adapter.type !== StorageProviderType.LOCAL) {
        return { thumbnail: null };
      }

      const key = `video-thumbnail:lock:${orgId}:${file.id}`;
      const token = randomUUID();
      const acquired = await ioRedis.set(key, token, 'EX', 300, 'NX');
      if (!acquired) {
        const current = await this._fileService.getFileById(orgId, fileId);
        return { thumbnail: current?.thumbnail || null };
      }
      lock = { key, token };

      const ext = extFromPath(file.path);
      let detectedMime: string | undefined;
      let info;
      if (file.fileSize > VIDEO_FRAME_MAX_BYTES) {
        info = await extractVideoFrameInfoFromStream(
          await adapter.readFileStream(file.path),
          ext,
        );
        detectedMime = info.detectedMime;
      } else {
        const buffer = await adapter.readFile(file.path);
        const detected = await fromBuffer(buffer).catch(() => undefined);
        detectedMime = detected?.mime;
        if (detectedMime === 'image/jpeg' || detectedMime === 'image/png') {
          return this._reclassify(orgId, file, 'image', detectedMime);
        }
        info = await extractVideoFrameInfo(buffer, ext);
      }
      if (detectedMime === 'image/jpeg' || detectedMime === 'image/png') {
        return this._reclassify(orgId, file, 'image', detectedMime);
      }
      if (info.hasAudioStream && !info.hasVideoStream) {
        const mime = detectedMime?.startsWith('audio/')
          ? detectedMime
          : detectedMime?.startsWith('video/')
            ? detectedMime.replace(/^video\//, 'audio/')
            : `audio/${ext}`;
        return this._reclassify(orgId, file, 'audio', mime);
      }
      if (!info.frame) return { thumbnail: null };

      const thumbnailPath = await adapter.writeBuffer(info.frame, 'image/jpeg');
      try {
        await this._fileService.saveMediaInformation(orgId, {
          id: file.id,
          thumbnail: thumbnailPath,
          alt: file.alt ?? '',
          thumbnailTimestamp: 0,
        });
      } catch (err) {
        try {
          await adapter.removeFile(thumbnailPath);
        } catch (cleanupErr) {
          this._logger.warn(
            `Could not remove orphaned video thumbnail ${thumbnailPath}: ${(cleanupErr as Error)?.message}`
          );
        }
        throw err;
      }
      if (file.thumbnail && file.thumbnail !== thumbnailPath) {
        try {
          await adapter.removeFile(file.thumbnail);
        } catch (err) {
          this._logger.warn(
            `Could not remove replaced video thumbnail ${file.thumbnail}: ${(err as Error)?.message}`
          );
        }
      }
      return { thumbnail: thumbnailPath };
    } catch (err) {
      this._logger.warn(
        `Video thumbnail generation failed for file ${fileId}: ${(err as Error)?.message}`
      );
      return { thumbnail: null };
    } finally {
      if (lock) {
        try {
          await ioRedis.eval(
            "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
            1,
            lock.key,
            lock.token,
          );
        } catch (err) {
          this._logger.warn(
            `Could not release video thumbnail lock for file ${fileId}: ${(err as Error)?.message}`
          );
        }
      }
    }
  }

  private async _reclassify(
    orgId: string,
    file: { id: string; metadata: unknown },
    type: 'image' | 'audio',
    mime: string,
  ): Promise<VideoThumbnailOutcome> {
    const updated = await this._fileService.reclassifyFile(
      orgId,
      file.id,
      type,
      mime,
      file.metadata,
    );
    return updated.count === 1
      ? { thumbnail: null, reclassified: { type, mime } }
      : { thumbnail: null };
  }

  async repairThumbnails(orgId: string, fileIds: string[]) {
    const ids = [...new Set(fileIds)];
    const stats = { scanned: ids.length, generated: 0, reclassified: 0, failed: 0 };
    const CONCURRENCY = 2;
    let cursor = 0;
    const worker = async () => {
      while (cursor < ids.length) {
        const fileId = ids[cursor++];
        const out = await this.generateOutcomeForFile(orgId, fileId, { force: true });
        if (out.thumbnail) {
          stats.generated++;
        } else if (out.reclassified) {
          stats.reclassified++;
        } else {
          stats.failed++;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ids.length) }, worker));
    return stats;
  }

  /**
   * Bounded backfill for one org: video files with no thumbnail, oldest
   * first. Small fixed concurrency — extraction spawns ffmpeg, so a wide
   * fan-out would stall the API process. Per-file failures are counted,
   * never abort the run. Pages past rows that cannot produce a thumbnail so
   * the first `limit` permanent failures cannot starve every later video.
   */
  async backfillOrgThumbnails(orgId: string, limit = 100) {
    const stats = { scanned: 0, generated: 0, reclassified: 0, failed: 0 };
    const batchSize = 25;
    let cursor: { createdAt: Date; id: string } | undefined;
    while (stats.generated + stats.reclassified < limit) {
      const rows = await this._fileService.findVideosWithoutThumbnail(
        orgId,
        batchSize,
        cursor
      );
      if (!rows.length) break;
      const last = rows[rows.length - 1];
      cursor = { createdAt: last.createdAt, id: last.id };
      stats.scanned += rows.length;

      const CONCURRENCY = 2;
      let index = 0;
      const worker = async () => {
        while (index < rows.length) {
          const row = rows[index++];
          const out = await this.generateOutcomeForFile(orgId, row.id);
          if (out.thumbnail) {
            stats.generated++;
          } else if (out.reclassified) {
            stats.reclassified++;
          } else {
            stats.failed++;
          }
        }
      };
      await Promise.all(Array.from({ length: CONCURRENCY }, worker));
      if (stats.generated + stats.reclassified >= limit) break;
      if (rows.length < batchSize) break;
    }
    return stats;
  }
}
