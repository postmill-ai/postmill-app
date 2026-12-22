import {
  Body,
  Controller,
  Delete,
  Get,
  BadRequestException,
  HttpException,
  Logger,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { UploadValidationError } from '@postmill-ai/provider-kernel';
import { GetOrgFromRequest } from '@postmill-ai/nestjs-libraries/user/org.from.request';
import { GetUserFromRequest } from '@postmill-ai/nestjs-libraries/user/user.from.request';
import { Organization, User } from '@prisma/client';
import { FileService, storagePathForLog } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { redactErrorForTelemetry } from '@postmill-ai/nestjs-libraries/utils/url-redaction';
import { NotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service';
import { CheckPolicies } from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import { AuthorizationActions, Sections } from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';
import { ApiCreatedResponse, ApiTags } from '@nestjs/swagger';
import { FileInterceptor } from '@nestjs/platform-express';
import { CustomFileValidationPipe } from '@postmill-ai/nestjs-libraries/upload/custom.upload.validation';
import { TempUploadCleanupInterceptor } from '@postmill-ai/nestjs-libraries/upload/temp-upload-cleanup.interceptor';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { VideoThumbnailService } from '@postmill-ai/nestjs-libraries/media/video-thumbnail.service';
import { StockMediaService, CONTENT_PACK_CAPABILITY_MAP } from '@postmill-ai/nestjs-libraries/media/stock/stock-media.service';
import { ContentPackDailyCapError } from '@postmill-ai/nestjs-libraries/media/stock/content-packs/content-pack.interface';
import { ImportFromUrlDto } from '@postmill-ai/nestjs-libraries/dtos/file/import.from.url.dto';
import { ProviderResolutionService } from '@postmill-ai/nestjs-libraries/providers/provider-resolution.service';
import { RequirePermission } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import { SaveMediaInformationDto } from '@postmill-ai/nestjs-libraries/dtos/file/save.media.information.dto';
import { CreateFolderDto } from '@postmill-ai/nestjs-libraries/dtos/file/create.folder.dto';
import { UpdateFolderDto } from '@postmill-ai/nestjs-libraries/dtos/file/update.folder.dto';
import { MoveMediaDto } from '@postmill-ai/nestjs-libraries/dtos/file/move.media.dto';
import { RenameMediaDto } from '@postmill-ai/nestjs-libraries/dtos/file/rename.media.dto';
import { UpdateMediaTagsDto } from '@postmill-ai/nestjs-libraries/dtos/file/update.media.tags.dto';
import { UpdateMediaDescriptionDto } from '@postmill-ai/nestjs-libraries/dtos/file/update.media.description.dto';
import { BulkDeleteMediaDto } from '@postmill-ai/nestjs-libraries/dtos/file/bulk.delete.media.dto';
import { BulkMoveMediaDto, BulkMoveMediaResponseDto } from '@postmill-ai/nestjs-libraries/dtos/file/bulk.move.media.dto';
import { BulkSaveMediaDto } from '@postmill-ai/nestjs-libraries/dtos/file/bulk.save.media.dto';
import { GetFilesByIdsQueryDto, GetFilesQueryDto } from '@postmill-ai/nestjs-libraries/dtos/file/get.files.query.dto';
import { RecordFileUsageDto } from '@postmill-ai/nestjs-libraries/dtos/file/record.file-usage.dto';
import { SaveMediaDto } from '@postmill-ai/nestjs-libraries/dtos/file/save.media.dto';
import { SavedMediaNoticeDto } from '@postmill-ai/nestjs-libraries/dtos/file/saved.media.notice.dto';
import { UploadServerBodyDto } from '@postmill-ai/nestjs-libraries/dtos/file/upload.server.dto';
import { UploadSimpleBodyDto } from '@postmill-ai/nestjs-libraries/dtos/file/upload.simple.dto';
import { SearchFilesQueryDto } from '@postmill-ai/nestjs-libraries/dtos/file/search.files.query.dto';
import { diskStorage } from 'multer';
import { tmpdir } from 'os';
import { mkdirSync } from 'fs';
import fs from 'fs';
import * as path from 'path';
import { UPLOAD_LIMITS } from '@postmill-ai/nestjs-libraries/upload/upload-limits';

const TMP_UPLOAD_DIR = path.join(tmpdir(), 'postmill-uploads');
try { mkdirSync(TMP_UPLOAD_DIR, { recursive: true }); } catch {}

/**
 * Turn a save-media refusal into the status + human reason persisted on the
 * notification. HttpExceptions carry user-facing messages by design; any other
 * error is reported generically so internals never surface in the library
 * notice.
 */
export function describeSaveMediaFailure(err: unknown): {
  status?: number;
  detail: string;
} {
  if (!(err instanceof HttpException)) {
    return { detail: 'the save request failed unexpectedly' };
  }

  const status = err.getStatus();
  const response = err.getResponse();
  const raw =
    typeof response === 'string'
      ? response
      : response && typeof response === 'object' && 'message' in response
        ? (response as { message?: unknown }).message
        : err.message;
  const message = Array.isArray(raw)
    ? raw.filter((part): part is string => typeof part === 'string').join('; ')
    : raw;

  return {
    status,
    detail:
      typeof message === 'string' && message.trim() ? message.trim() : err.message,
  };
}

type BulkSaveBodyItem = {
  name: string;
  path: string;
  originalName?: string;
  folderId?: string | null;
};

type BulkSavePreparedItem = BulkSaveBodyItem & {
  fileSize?: number;
  storageConfigId?: string | null;
  notice?: string;
  cleanup?: () => Promise<boolean | void>;
  removeSource?: () => Promise<void>;
};

type CopyCleanupOutcome = {
  removed: boolean;
  path?: string;
};

type RefusedBulkSaveItem = {
  index: number;
  bodyItem: BulkSaveBodyItem;
  prepared?: BulkSavePreparedItem;
  copyCleanup?: CopyCleanupOutcome;
};

@ApiTags('Files')
@Controller('/files')
export class FilesController {
  private readonly _logger = new Logger(FilesController.name);

  constructor(
    private _fileService: FileService,
    private _storageService: StorageService,
    private _stockMediaService: StockMediaService,
    private _resolution: ProviderResolutionService,
    private _videoThumbnailService: VideoThumbnailService,
    private _notificationService: NotificationService
  ) {}

  // Uploaded videos get an async thumbnail (fire-and-forget — the upload
  // response never waits on ffmpeg).
  private _enqueueVideoThumbnail(orgId: string, file: Express.Multer.File, savedId: string) {
    if (file?.mimetype?.startsWith('video/')) {
      this._videoThumbnailService.enqueueGenerate(orgId, savedId);
    }
  }

  /**
   * Best-effort removal of already-exported objects whose save was refused.
   * The service keeps any path a File row still references and never throws;
   * this wrapper only makes sure a cleanup failure cannot replace the refusal.
   * Returns each item's cleanup outcome so a refusal notice can say whether
   * its exported object was actually removed.
   */
  private async _discardUntrackedObjectsWithOutcomes<T extends { path: string; folderId?: string | null }>(
    orgId: string,
    items: T[]
  ): Promise<Array<{ item: T; removed: boolean }>> {
    return Promise.all(
      items.map(async (item) => {
        try {
          const removed = await this._fileService.discardUntrackedStorageObject(
            orgId,
            item.path,
            item.folderId
          );
          return { item, removed: Boolean(removed) };
        } catch (cleanupErr) {
          this._logger.warn(
            `Failed to discard stored object ${storagePathForLog(item.path)} for org=${orgId} after save failure: ${redactErrorForTelemetry(cleanupErr)}`
          );
          return { item, removed: false };
        }
      })
    );
  }

  private async _discardUntrackedObjects(
    orgId: string,
    items: Array<{ path: string; folderId?: string | null }>
  ): Promise<boolean> {
    const results = await this._discardUntrackedObjectsWithOutcomes(orgId, items);
    return results.some((result) => result.removed);
  }

  /**
   * Run a cross-provider copy cleanup callback and preserve its outcome so a
   * refusal notice can name the copied object left in storage. Cleanup stays
   * best-effort: a rejection is logged and reported as not removed, never
   * rethrown.
   */
  private async _runCopyCleanup(
    orgId: string,
    item: { path: string; cleanup?: () => Promise<boolean | void> }
  ): Promise<CopyCleanupOutcome | undefined> {
    if (!item.cleanup) return undefined;
    try {
      const removed = await item.cleanup();
      return removed === false
        ? { removed: false, path: item.path }
        : { removed: true };
    } catch (cleanupErr) {
      this._logger.warn(
        `Failed to remove copied storage object ${storagePathForLog(item.path)} for org=${orgId} after save failure: ${redactErrorForTelemetry(cleanupErr)}`
      );
      return { removed: false, path: item.path };
    }
  }

  // ── File CRUD ────────────────────────────────────────────

  @Get('/by-ids')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  async getFilesByIds(@GetOrgFromRequest() org: Organization, @Query() query: GetFilesByIdsQueryDto) {
    const ids = [...new Set((query.ids || '').split(',').map((id) => id.trim()).filter(Boolean))];
    if (ids.length > 100) throw new BadRequestException('At most 100 file ids may be requested');
    return { results: ids.length ? await this._fileService.getByIds(org.id, ids) : [] };
  }

  @Get('/')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  getFiles(
    @GetOrgFromRequest() org: Organization,
    @Query() query: GetFilesQueryDto
  ) {
    return this._fileService.getFiles(
      org.id,
      query.page,
      query.search,
      query.folderId,
      query.type,
      query.tag,
      query.sort,
      query.order,
      query.limit,
      // AI-designer intermediates stay hidden for a highlight link too: the
      // eleven-argument service signature keeps this slot explicit, so the
      // highlight id can never land in the designer-inclusion flag.
      undefined,
      query.highlight
    );
  }

  @Post('/upload-server')
  @CheckPolicies(
    [AuthorizationActions.Create, Sections.MEDIA],
    [AuthorizationActions.Create, Sections.STORAGE]
  )
  @RequirePermission('media', 'create')
  @UseInterceptors(FileInterceptor('file', {
      storage: diskStorage({
          destination: TMP_UPLOAD_DIR,
      }),
      limits: { fileSize: UPLOAD_LIMITS.maxBytes }
  }), TempUploadCleanupInterceptor)
  async uploadServer(
    @GetOrgFromRequest() org: Organization,
    // The pipe must be bound to the FILE param, never via @UsePipes: method-scoped
    // pipes also run on @Body() and on custom param decorators (createParamDecorator
    // assigns a string paramtype, which Nest's isPipeable() accepts), so the
    // file-only validation would reject the org/body and 400 every upload.
    @UploadedFile(new CustomFileValidationPipe()) file: Express.Multer.File,
    @Body() body: UploadServerBodyDto
  ) {
    const folderId = body.folderId;
    const saveAttemptKey = body.saveAttemptKey;
    try {
      // A retry of a committed upload (typically after a lost response) returns
      // the existing row without storing or metering a second object.
      if (saveAttemptKey) {
        const existing = await this._fileService.findBySaveAttemptKey(
          org.id,
          saveAttemptKey
        );
        if (existing) {
          return existing;
        }
      }
      const { adapter, configId } = await this._storageService.resolveAdapterForFolderWithConfigId(folderId, org.id, { forWrite: true });
      await this._storageService.assertWithinProviderQuota(adapter, org.id, file?.size || 0, configId);
      const originalName = file?.originalname || '';
      const uploadedFile = await adapter.uploadFile(file).catch((err) => {
        // Client sent a file we refuse (MIME sniff failed the allow-list) —
        // that's a 400, not a 500. Mapping here also keeps it out of Sentry
        // (the global filter ignores HttpExceptions).
        if (err instanceof UploadValidationError) {
          throw new BadRequestException(err.message);
        }
        throw err;
      });
      const discardUploadedObject = async () => {
        // M4: the object is already stored — on ANY post-write failure (402 quota,
        // folder-ownership 404, DB error) best-effort delete it so a failed upload
        // doesn't leak orphan bytes. A cleanup failure is logged, never rethrown —
        // the original error must surface.
        try {
          await adapter.removeFile(uploadedFile.path);
        } catch (cleanupErr) {
          this._logger.warn(
            `Failed to clean up stored object ${uploadedFile.path} after upload failure: ${(cleanupErr as Error).message}`
          );
        }
      };
      try {
        const saved = await this._fileService.saveFile(
          org.id,
          uploadedFile.originalname,
          uploadedFile.path,
          originalName,
          folderId,
          file?.size,
          {
            internal: body.internal,
            designId: body.designId,
            outputId: body.outputId,
            formatId: body.formatId,
            pageNumber: body.pageNumber,
            ...(body.sourceDesignName
              ? { source: 'designer', sourceDesignName: body.sourceDesignName }
              : {}),
            mimeType: uploadedFile.mimetype || file?.mimetype,
            storageConfigId: configId,
            ...(saveAttemptKey ? { saveAttemptKey } : {}),
          }
        );
        this._enqueueVideoThumbnail(org.id, file, saved.id);
        return saved;
      } catch (err) {
        // A concurrent retry with the same attempt key can win the unique
        // constraint race. Return that committed row and drop only this
        // request's duplicate stored object.
        if (
          saveAttemptKey &&
          (err as { code?: string })?.code === 'P2002'
        ) {
          const existing = await this._fileService.findBySaveAttemptKey(
            org.id,
            saveAttemptKey
          );
          if (existing) {
            await discardUploadedObject();
            return existing;
          }
        }
        await discardUploadedObject();
        throw err;
      }
    } finally {
      if (file?.path) { try { await fs.promises.unlink(file.path); } catch { /* best-effort */ } }
    }
  }

  @Post('/upload-simple')
  @CheckPolicies(
    [AuthorizationActions.Create, Sections.MEDIA],
    [AuthorizationActions.Create, Sections.STORAGE]
  )
  @RequirePermission('media', 'create')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: UPLOAD_LIMITS.maxBytes } }))
  async uploadSimple(
    @GetOrgFromRequest() org: Organization,
    // See uploadServer: the pipe belongs on the FILE param, not on the method.
    @UploadedFile(new CustomFileValidationPipe()) file: Express.Multer.File,
    @Body() body: UploadSimpleBodyDto,
    @GetUserFromRequest() user?: User
  ) {
    const folderId = body.folderId;
    const preventSave = body.preventSave ?? false;
    const { adapter, configId } = await this._storageService.resolveAdapterForFolderWithConfigId(folderId, org.id, { forWrite: true });
    await this._storageService.assertWithinProviderQuota(adapter, org.id, file?.size || 0, configId);
    const originalName = file.originalname;
    const getFile = await adapter.uploadFile(file).catch((err) => {
      // Same mapping as uploadServer: rejected client files are 400s, not 500s.
      if (err instanceof UploadValidationError) {
        throw new BadRequestException(err.message);
      }
      throw err;
    });

    if (preventSave) {
      const { path } = getFile;
      return { path };
    }

    try {
      const saved = await this._fileService.saveFile(
        org.id,
        getFile.originalname,
        getFile.path,
        originalName,
        folderId,
        file?.size,
        {
          internal: body.internal,
          source: body.sourceDesignName ? 'designer' : body.source,
          sourceDesignName: body.sourceDesignName,
          attribution: body.attribution,
          aiDesigner: body.aiDesigner,
          designId: body.designId,
          outputId: body.outputId,
          formatId: body.formatId,
          pageNumber: body.pageNumber,
          mimeType: getFile.mimetype || file?.mimetype,
          storageConfigId: configId,
        }
      );
      this._enqueueVideoThumbnail(org.id, file, saved.id);
      if (body.voiceoverRecording) {
        await this._notifyRecordedVoiceoverSaved(org.id, user?.id, saved);
      }
      return saved;
    } catch (err) {
      // M4: same delete-on-failure as uploadServer — the stored object must not
      // leak when the post-write save fails. Cleanup failure is logged only.
      try {
        await adapter.removeFile(getFile.path);
      } catch (cleanupErr) {
        this._logger.warn(
          `Failed to clean up stored object ${getFile.path} after upload failure: ${(cleanupErr as Error).message}`
        );
      }
      throw err;
    }
  }

  @Post('/save-media')
  // STORAGE intentionally stays out of the policy list: the guard refuses at
  // the hosted cap before the handler runs, which would strand the paid
  // Transloadit export with no chance to discard it. FileService's quota
  // checks (importFromPath/saveFile) enforce the same cap inside the handler,
  // so a refusal can still clean up the already-stored object.
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async saveMedia(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: SaveMediaDto
  ) {
    if (!body.name) {
      // No File row will be created, so the export already written to storage
      // must not be left behind as untracked bytes.
      await this._discardUntrackedObjects(org.id, [body]);
      return false;
    }
    // Retries of the same save attempt return the committed row without
    // re-reading or re-copying storage. The lookup is keyed by the client's
    // durable attempt id, so a path-changing copy/canonicalization cannot
    // hide the row.
    if (body.saveAttemptKey) {
      const existing = await this._fileService.findBySaveAttemptKey(
        org.id,
        body.saveAttemptKey
      );
      if (existing) {
        return existing;
      }
    }
    let imported;
    try {
      imported = await this._fileService.importFromPath(
        org.id,
        body.path,
        body.folderId
      );
    } catch (err) {
      // The Transloadit export is already written to storage before this route
      // runs. A refused save (quota, folder ownership, DB error) must not leave
      // that paid object behind as untracked bytes. Best-effort: the helper only
      // removes org-owned paths no File row references, and the original
      // refusal always surfaces.
      const removed = await this._discardUntrackedObjects(org.id, [body]);
      await this._recordSaveMediaFailure(org.id, user?.id, body, err, removed);
      throw err;
    }
    // A failed cross-provider copy keeps the row at the owning provider's root
    // and returns the destination folder (null = library root) plus a notice.
    const folderId =
      imported.folderId !== undefined ? imported.folderId : body.folderId;
    try {
      const saved = await this._fileService.saveFile(
        org.id,
        body.name,
        imported.path ?? body.path,
        body.originalName || undefined,
        folderId ?? undefined,
        imported.fileSize,
        ...(imported.configId !== undefined || body.saveAttemptKey
          ? [
              {
                ...(imported.configId !== undefined
                  ? { storageConfigId: imported.configId }
                  : {}),
                ...(body.saveAttemptKey
                  ? { saveAttemptKey: body.saveAttemptKey }
                  : {}),
              },
            ]
          : [])
      );
      await imported.removeSource?.();
      if (imported.notice) {
        await this._notifyMediaSaveFallback(
          user?.id,
          org.id,
          [body.name],
          folderId
        );
        return { ...saved, notice: imported.notice };
      }
      return saved;
    } catch (err) {
      // A concurrent retry with the same attempt key can win the unique
      // constraint race. Return that committed row and drop only this
      // request's duplicate copy.
      if (
        body.saveAttemptKey &&
        (err as { code?: string })?.code === 'P2002'
      ) {
        const existing = await this._fileService.findBySaveAttemptKey(
          org.id,
          body.saveAttemptKey
        );
        if (existing) {
          if (imported.cleanup) {
            let remainingCopy: string | undefined;
            try {
              const copyRemoved = await imported.cleanup();
              if (copyRemoved === false) {
                remainingCopy = imported.path ?? body.path;
              }
            } catch (cleanupErr) {
              remainingCopy = imported.path ?? body.path;
              this._logger.warn(
                `Failed to discard duplicate copied object ${storagePathForLog(remainingCopy)} for org=${org.id} after save failure: ${redactErrorForTelemetry(cleanupErr)}`
              );
            }
            if (remainingCopy) {
              await this._recordMediaDuplicateCopy(
                org.id,
                user?.id,
                body,
                remainingCopy
              );
            }
          }
          return existing;
        }
      }
      // A cross-provider import copied the bytes into the folder's provider;
      // if the row cannot be written, do not leave the copy behind. Keep track
      // of a failed removal so the durable notice names the remaining object.
      const remainingCopyPaths: string[] = [];
      const copyOutcome = await this._runCopyCleanup(org.id, {
        path: imported.path ?? body.path,
        cleanup: imported.cleanup,
      });
      if (copyOutcome && !copyOutcome.removed) {
        remainingCopyPaths.push(copyOutcome.path ?? imported.path ?? body.path);
      }
      const removed = await this._discardUntrackedObjects(org.id, [body]);
      await this._recordSaveMediaFailure(
        org.id,
        user?.id,
        body,
        err,
        removed,
        remainingCopyPaths
      );
      throw err;
    }
  }

  /**
   * Authenticated org-scoped reconciliation lookup for a save attempt. Returns
   * the exact committed row (or null) regardless of whether a cross-provider
   * copy or canonicalization changed the stored path.
   */
  @Get('/save-attempt/:saveAttemptKey')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  async findSavedByAttemptKey(
    @GetOrgFromRequest() org: Organization,
    @Param('saveAttemptKey') saveAttemptKey: string
  ) {
    const file = await this._fileService.findBySaveAttemptKey(
      org.id,
      saveAttemptKey
    );
    return { file: file ?? null };
  }

  /**
   * The recording is already persisted, so a notification failure must not turn
   * the upload into an error; the client still receives the saved File row.
   */
  private async _notifyRecordedVoiceoverSaved(
    orgId: string,
    userId: string | undefined,
    file: { id: string; name?: string; path?: string }
  ) {
    if (!userId) return;
    try {
      await this._notificationService.notifyRecordedVoiceoverSaved(
        orgId,
        userId,
        file
      );
    } catch (err) {
      this._logger.warn(
        `recorded voiceover notification failed for org=${orgId}: ${(err as Error).message}`
      );
    }
  }

  /**
   * A fallback save already succeeded, so a notification failure must not turn
   * the upload into an error. The immediate warning still reaches the client.
   */
  private async _notifyMediaSaveFallback(
    userId: string | undefined,
    orgId: string,
    names: string[],
    folderId?: string | null
  ) {
    if (!userId) return;
    try {
      await this._notificationService.notifyMediaSaveFallback({
        orgId,
        userId,
        names,
        folderId,
      });
    } catch (err) {
      this._logger.warn(
        `save-media fallback notification failed for org=${orgId}: ${(err as Error).message}`
      );
    }
  }

  /**
   * A completed assembly is already produced and stored, but a refused
   * save-media leaves no File row. Persist a direct, per-user in-app notice
   * naming the file and the storage path where it remains (or that the
   * best-effort cleanup removed it), so the missing library item is
   * discoverable after the request (the warn log is not). Never let a
   * notification failure mask the original save error.
   */
  private async _recordSaveMediaFailure(
    orgId: string,
    userId: string | undefined,
    body: SaveMediaDto,
    err: unknown,
    removed: boolean,
    remainingPaths: string[] = []
  ) {
    const { status, detail } = describeSaveMediaFailure(err);
    const remaining = [
      ...new Set(remainingPaths.filter((value) => Boolean(value))),
    ];
    const overallRemoved = removed && remaining.length === 0;
    try {
      await this._notificationService.notifyMediaSaveFailed({
        orgId,
        userId,
        fileName: body.name,
        path: body.path,
        status,
        detail,
        ...(overallRemoved ? { removed: true } : {}),
        ...(removed && remaining.length > 0
          ? { sourcePathRemoved: true }
          : {}),
        ...(remaining.length > 0 ? { remainingPaths: remaining } : {}),
      });
    } catch (notificationErr) {
      this._logger.warn(
        `Failed to record save-media failure for org=${orgId}: ${(notificationErr as Error)?.message}`
      );
    }
  }

  /**
   * A concurrent retry already committed the File row, so the save itself
   * succeeded; persist a durable notice only when this attempt's duplicate
   * cross-provider copy could not be removed and remains untracked.
   */
  private async _recordMediaDuplicateCopy(
    orgId: string,
    userId: string | undefined,
    body: SaveMediaDto,
    remainingPath: string
  ) {
    try {
      await this._notificationService.notifyMediaSaveFailed({
        orgId,
        userId,
        fileName: body.name,
        path: remainingPath,
        duplicateCopy: true,
        remainingPaths: [remainingPath],
      });
    } catch (notificationErr) {
      this._logger.warn(
        `Failed to record duplicate save-media copy for org=${orgId}: ${(notificationErr as Error)?.message}`
      );
    }
  }

  @Post('/:id/promote-queue-artifact')
  @CheckPolicies(
    [AuthorizationActions.Create, Sections.STORAGE],
    [AuthorizationActions.Create, Sections.MEDIA]
  )
  @RequirePermission('media', 'create')
  promoteQueueArtifact(@GetOrgFromRequest() org: Organization, @Param('id') id: string) {
    return this._fileService.promoteMediaQueueArtifact(org.id, id);
  }

  @Delete('/:id')
  @CheckPolicies([AuthorizationActions.Delete, Sections.MEDIA])
  @RequirePermission('media', 'delete')
  async deleteFile(@GetOrgFromRequest() org: Organization, @Param('id') id: string) {
    await this._fileService.deleteFile(org.id, id);
    return { success: true };
  }

  /**
   * A completed upload whose destination cannot hold media is already a File
   * row (and quota). Record a persistent in-app notice for the uploader so the
   * media is discoverable later instead of only in the passive Files list.
   */
  @Post('/saved-notice')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  savedMediaNotice(
    @GetUserFromRequest() user: User,
    @GetOrgFromRequest() org: Organization,
    @Body() body: SavedMediaNoticeDto
  ) {
    return this._fileService.notifySavedWithoutDestination(
      org.id,
      user.id,
      body.fileIds
    );
  }

  @Post('/information')
  @CheckPolicies([AuthorizationActions.Update, Sections.MEDIA])
  @RequirePermission('media', 'update')
  saveMediaInformation(
    @GetOrgFromRequest() org: Organization,
    @Body() body: SaveMediaInformationDto
  ) {
    return this._fileService.saveMediaInformation(org.id, body);
  }

  // ── Folder Endpoints ─────────────────────────────────────────

  @Get('/folders')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  getFolderTree(@GetOrgFromRequest() org: Organization) {
    return this._fileService.getFolderTree(org.id);
  }

  @Get('/limits')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  getUploadLimits() {
    return {
      maxBytes: UPLOAD_LIMITS.maxBytes,
      image: UPLOAD_LIMITS.image,
      video: UPLOAD_LIMITS.video,
      audio: UPLOAD_LIMITS.audio,
      document: UPLOAD_LIMITS.document,
    };
  }

  @Post('/folders')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  createFolder(
    @GetOrgFromRequest() org: Organization,
    @Body() body: CreateFolderDto
  ) {
    return this._fileService.createFolder(org.id, body);
  }

  @Put('/folders/:id')
  @CheckPolicies([AuthorizationActions.Update, Sections.MEDIA])
  @RequirePermission('media', 'update')
  updateFolder(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: UpdateFolderDto
  ) {
    return this._fileService.updateFolder(org.id, id, body);
  }

  @Delete('/folders/:id')
  @CheckPolicies([AuthorizationActions.Delete, Sections.MEDIA])
  @RequirePermission('media', 'delete')
  async deleteFolder(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    // force=true unfiles the folder's contents instead of rejecting (the FKs
    // are ON DELETE SET NULL); the default rejects a non-empty folder with a
    // readable 400.
    @Query('force') force?: string
  ) {
    await this._fileService.deleteFolder(org.id, id, force === 'true');
    return { success: true };
  }

  // ── File Management ────────────────────────────────────

  @Put('/:id/move')
  @CheckPolicies([AuthorizationActions.Update, Sections.MEDIA])
  @RequirePermission('media', 'update')
  moveFile(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: MoveMediaDto
  ) {
    return this._fileService.moveFile(org.id, id, body.folderId || null);
  }

  @Put('/:id/rename')
  @CheckPolicies([AuthorizationActions.Update, Sections.MEDIA])
  @RequirePermission('media', 'update')
  renameFile(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: RenameMediaDto
  ) {
    return this._fileService.renameFile(org.id, id, body.name);
  }

  @Put('/:id/tags')
  @CheckPolicies([AuthorizationActions.Update, Sections.MEDIA])
  @RequirePermission('media', 'update')
  updateFileTags(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: UpdateMediaTagsDto
  ) {
    return this._fileService.updateFileTags(org.id, id, body.tags);
  }

  @Put('/:id/description')
  @CheckPolicies([AuthorizationActions.Update, Sections.MEDIA])
  @RequirePermission('media', 'update')
  updateFileDescription(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: UpdateMediaDescriptionDto
  ) {
    return this._fileService.updateFileDescription(org.id, id, body.description || '');
  }

  @Post('/bulk/delete')
  @CheckPolicies([AuthorizationActions.Delete, Sections.MEDIA])
  @RequirePermission('media', 'delete')
  bulkDelete(
    @GetOrgFromRequest() org: Organization,
    @Body() body: BulkDeleteMediaDto
  ) {
    return this._fileService.bulkDelete(org.id, body.ids);
  }

  @Post('/bulk/move')
  @ApiCreatedResponse({ type: BulkMoveMediaResponseDto })
  @CheckPolicies([AuthorizationActions.Update, Sections.MEDIA])
  @RequirePermission('media', 'update')
  async bulkMove(
    @GetOrgFromRequest() org: Organization,
    @Body() body: BulkMoveMediaDto
  ): Promise<BulkMoveMediaResponseDto> {
    // 1.2: the repository's bulkMove updateMany is NOT org-scoped, so restrict
    // the id set to files the caller's org actually owns before moving. Foreign
    // ids drop out here → they affect 0 rows.
    const owned = await this._fileService.getByIds(org.id, body.ids);
    const ownedIds = owned.map((f) => f.id);
    const moved = await this._fileService.bulkMove(org.id, ownedIds, body.folderId || null);
    // The ownership pre-filter also drops ids that were deleted or never
    // belonged to this org. Report those alongside the service's failed ids so
    // the caller can keep every file that stayed in the old folder selected.
    const ownedSet = new Set(ownedIds);
    const droppedIds = body.ids.filter((id) => !ownedSet.has(id));
    if (!droppedIds.length) return moved;
    return {
      ...moved,
      failedIds: [...new Set([...(moved.failedIds ?? []), ...droppedIds])],
    };
  }

  @Get('/search')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  searchFiles(
    @GetOrgFromRequest() org: Organization,
    @Query() query: SearchFilesQueryDto
  ) {
    return this._fileService.searchFiles(org.id, query.q, query.folderId);
  }

  @Get('/folder/:folderId')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  getFilesByFolder(
    @GetOrgFromRequest() org: Organization,
    @Param('folderId') folderId: string,
    @Query('page', new ParseIntPipe({ optional: true })) page?: number
  ) {
    return this._fileService.getFilesByFolder(org.id, folderId, page);
  }

  @Get('/folder/:folderId/contents')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  async getFolderContents(
    @GetOrgFromRequest() org: Organization,
    @Param('folderId') folderId: string
  ) {
    // 1.1: this was the lone folder route missing an ownership check — validate
    // the folder belongs to the caller's org before disclosing its contents.
    await this._fileService.getFolder(org.id, folderId);
    return this._fileService.getFolderContents(org.id, folderId);
  }

  /**
   * Persist a per-user in-app notice for a failed or partially failed bulk
   * save. Saved rows already live in Files and refused exports may remain in
   * storage, so the notice names both sides and each refused export's cleanup
   * outcome. Never let notification failure mask the original save error.
   */
  private async _notifyMediaBulkSaveFailed(
    orgId: string,
    userId: string | undefined,
    err: unknown,
    saved: any[],
    refused: Array<{
      name: string;
      path: string;
      removed: boolean;
      remainingPaths?: string[];
    }>
  ) {
    if (!userId) return;
    const { status, detail } = describeSaveMediaFailure(err);
    try {
      await this._notificationService.notifyMediaBulkSaveFailed({
        orgId,
        userId,
        saved: saved.map((file: any) =>
          String(file?.name || file?.originalName || 'file')
        ),
        refused: refused.map((item) => ({
          name: String(item?.name || 'file'),
          path: String(item?.path || ''),
          removed: Boolean(item.removed),
          ...(item.remainingPaths && item.remainingPaths.length > 0
            ? {
                remainingPaths: item.remainingPaths.map((part) =>
                  String(part || '')
                ),
              }
            : {}),
        })),
        status,
        detail,
      });
    } catch (notificationErr) {
      this._logger.warn(
        `Failed to record bulk save failure for org=${orgId}: ${(notificationErr as Error)?.message}`
      );
    }
  }

  @Post('/bulk/save')
  // STORAGE intentionally stays out of the policy list, matching saveMedia:
  // the guard would 402 before the handler can discard already-exported
  // objects. FileService's quota checks (importFromPath/saveFile) enforce the
  // same cap inside the handler, so a refusal still triggers cleanup.
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async bulkSaveFiles(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: BulkSaveMediaDto
  ) {
    let saved: any[] = [];
    const preparedByIndex = new Map<number, BulkSavePreparedItem>();
    const copyCleanupByIndex = new Map<number, CopyCleanupOutcome>();
    // Until an outcome says otherwise, the whole batch is refused: an import
    // failure leaves no row for any item.
    let refusedEntries: RefusedBulkSaveItem[] = body.items.map(
      (bodyItem, index) => ({ index, bodyItem })
    );
    try {
      const settled = await Promise.allSettled(
        body.items.map(async (item, index) => {
          const imported = await this._fileService.importFromPath(
            org.id,
            item.path,
            item.folderId
          );
          const prepared: BulkSavePreparedItem = {
            ...item,
            path: imported.path ?? item.path,
            fileSize: imported.fileSize,
            ...(imported.configId !== undefined
              ? { storageConfigId: imported.configId }
              : {}),
            ...(imported.folderId !== undefined
              ? { folderId: imported.folderId }
              : {}),
            ...(imported.notice ? { notice: imported.notice } : {}),
            ...(imported.cleanup ? { cleanup: imported.cleanup } : {}),
            ...(imported.removeSource
              ? { removeSource: imported.removeSource }
              : {}),
          };
          return { index, item: prepared };
        })
      );
      for (const result of settled) {
        if (result.status === 'fulfilled') {
          preparedByIndex.set(result.value.index, result.value.item);
        }
      }
      const failure = settled.find((result) => result.status === 'rejected');
      if (failure) {
        // A sibling import can fail after another item already copied its bytes
        // into the destination provider. Those copies have no row to own them,
        // so remove them before surfacing the error. Cleanup is best-effort:
        // a removal failure must not mask the import error, and its outcome is
        // kept so the refusal notice names any copied object left behind.
        await Promise.all(
          [...preparedByIndex.entries()]
            .filter(([, prepared]) => Boolean(prepared.cleanup))
            .map(async ([index, prepared]) => {
              const outcome = await this._runCopyCleanup(org.id, prepared);
              if (outcome) {
                copyCleanupByIndex.set(index, outcome);
              }
            })
        );
        throw failure.reason;
      }
      const items = settled.flatMap((result) =>
        result.status === 'fulfilled' ? [result.value.item] : []
      );
      let saveError: unknown;
      if (typeof this._fileService.bulkSaveWithOutcomes === 'function') {
        const outcome = await this._fileService.bulkSaveWithOutcomes(
          org.id,
          items
        );
        saved = outcome.saved;
        saveError = outcome.error;
        if (Array.isArray(outcome.failed) && outcome.failed.length > 0) {
          refusedEntries = outcome.failed
            .map((entry): RefusedBulkSaveItem | null => {
              const bodyItem = body.items[entry.index];
              if (!bodyItem) return null;
              if (entry.cleanup) {
                copyCleanupByIndex.set(entry.index, entry.cleanup);
              }
              return {
                index: entry.index,
                bodyItem,
                prepared: preparedByIndex.get(entry.index),
                copyCleanup: entry.cleanup,
              };
            })
            .filter((entry): entry is RefusedBulkSaveItem => Boolean(entry));
        } else if (saveError && outcome.failed === undefined) {
          // Older service shapes only returned the first error. Treat the
          // batch as refused rather than claiming rows were saved.
          refusedEntries = body.items.map((bodyItem, index) => ({
            index,
            bodyItem,
            prepared: preparedByIndex.get(index),
            copyCleanup: copyCleanupByIndex.get(index),
          }));
        }
      } else {
        try {
          saved = await this._fileService.bulkSave(org.id, items);
        } catch (bulkErr) {
          saved = [];
          saveError = bulkErr;
          refusedEntries = body.items.map((bodyItem, index) => ({
            index,
            bodyItem,
            prepared: preparedByIndex.get(index),
            copyCleanup: copyCleanupByIndex.get(index),
          }));
        }
      }
      const fallbacks = saved.filter((file: any) => file.notice);
      if (fallbacks.length > 0) {
        await this._notifyMediaSaveFallback(
          user?.id,
          org.id,
          fallbacks.map((file: any) => file.name),
          fallbacks[0].folderId
        );
      }
      if (saveError) {
        throw saveError;
      }
      return saved;
    } catch (err) {
      // The exports are already in storage: on a refused batch remove the
      // objects that got no row. bulkSave settles every save before it
      // returns its outcome, so no row can commit after this cleanup runs.
      // A cross-provider item may also have a copied destination object whose
      // cleanup outcome came from the service; combine both so the notice
      // reports removed only when no untracked object remains.
      const cleanup = await Promise.all(
        refusedEntries.map(async (entry) => {
          const [sourceCleanup] = await this._discardUntrackedObjectsWithOutcomes(
            org.id,
            [
              {
                name: entry.bodyItem.name,
                path: entry.bodyItem.path,
                folderId: entry.bodyItem.folderId,
              },
            ]
          );
          const sourceRemoved = Boolean(sourceCleanup?.removed);
          const copyCleanup =
            entry.copyCleanup ?? copyCleanupByIndex.get(entry.index);
          const copyRemoved = copyCleanup ? copyCleanup.removed : true;
          const remainingPaths: string[] = [];
          if (!sourceRemoved) {
            remainingPaths.push(entry.bodyItem.path);
          }
          if (copyCleanup && !copyCleanup.removed) {
            const copiedPath =
              copyCleanup.path ??
              (entry.prepared && entry.prepared.path !== entry.bodyItem.path
                ? entry.prepared.path
                : '');
            if (copiedPath && !remainingPaths.includes(copiedPath)) {
              remainingPaths.push(copiedPath);
            }
          }
          const removed = sourceRemoved && copyRemoved;
          return {
            name: entry.bodyItem.name,
            path: remainingPaths[0] ?? entry.bodyItem.path,
            ...(remainingPaths.length > 1 ? { remainingPaths } : {}),
            removed,
          };
        })
      );
      await this._notifyMediaBulkSaveFailed(
        org.id,
        user?.id,
        err,
        saved,
        cleanup
      );
      throw err;
    }
  }

  @Post('/:id/usage')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  recordUsage(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: RecordFileUsageDto
  ) {
    return this._fileService.recordUsage(org.id, id, body.action, body.actionId);
  }

  @Post('/:id/trash')
  @CheckPolicies([AuthorizationActions.Delete, Sections.MEDIA])
  @RequirePermission('media', 'delete')
  async softDelete(@GetOrgFromRequest() org: Organization, @Param('id') id: string) {
    await this._fileService.softDelete(id, org.id);
    return { success: true };
  }

  @Post('/:id/restore')
  @CheckPolicies([AuthorizationActions.Update, Sections.MEDIA])
  @RequirePermission('media', 'update')
  async restore(@GetOrgFromRequest() org: Organization, @Param('id') id: string) {
    await this._fileService.restore(id, org.id);
    return { success: true };
  }

  @Get('/trash')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  async getTrash(@GetOrgFromRequest() org: Organization) {
    const trashed = await this._fileService.getTrashed(org.id);
    return trashed;
  }

  // ── Import from URL ────────────────────────────────────

  @Post('/import')
  @CheckPolicies(
    [AuthorizationActions.Create, Sections.MEDIA],
    [AuthorizationActions.Create, Sections.STORAGE]
  )
  @RequirePermission('media', 'create')
  async importFromUrl(
    @GetOrgFromRequest() org: Organization,
    @Body() body: ImportFromUrlDto
  ) {
    const contentPackIdentifiers = this._resolution
      .listManifests('contentpack')
      .map((m) => m.providerId);
    if (body.source && contentPackIdentifiers.includes(body.source)) {
      // Content-pack search results are previews/comps. Never fall through to a
      // plain URL import (that stores the unlicensed preview); require the
      // provider asset id so the licensed download is minted below.
      if (!body.downloadLocation) {
        throw new HttpException(
          'Content pack imports require the provider asset id',
          400,
        );
      }
      const capability = CONTENT_PACK_CAPABILITY_MAP[(body.type || 'photos').toLowerCase()];
      if (!capability) {
        throw new HttpException(`Unsupported content pack type: ${body.type}`, 400);
      }
      // Validate the destination folder and its mount state before minting the
      // licensed provider download, so a rejected import cannot consume the
      // org's provider download quota.
      await this._fileService.assertImportFolderWritable(org.id, body.folderId);
      try {
        const { url: licensedUrl, attribution } =
          await this._stockMediaService.importContentPackAsset(
            org.id,
            body.source,
            body.downloadLocation,
            body.type,
          );
        // Licensed downloads can be SVG (provider-chosen format); the service
        // rasterizes them to PNG rather than rejecting — never storing raw SVG.
        // Attribution disclosed by the provider on the download response (e.g.
        // Vecteezy's requires_attribution/required_attribution_url) is persisted
        // on the imported file and overrides any client-supplied value.
        return await this._fileService.importFromUrl(org.id, {
          ...body,
          url: licensedUrl,
          ...(attribution ? { attribution: { ...body.attribution, ...attribution } } : {}),
          rasterizeSvg: true,
        });
      } catch (err) {
        if (err instanceof ContentPackDailyCapError) {
          throw new HttpException(err.message, 402);
        }
        // The org's own storage limits (402 hosted quota, 413 size or BYO
        // quota) and a write into an unmounted folder (400) carry fixed
        // actionable messages with nothing from the provider in them.
        if (
          err instanceof HttpException &&
          [400, 402, 413].includes(err.getStatus())
        ) {
          throw err;
        }
        if (
          err instanceof Error &&
          err.message.startsWith('Unsupported content pack type')
        ) {
          throw new HttpException(err.message, 400);
        }
        // 6.3: never leak the raw upstream provider body to the client — log the
        // detail server-side, return a generic message.
        this._logger.warn(
          `Content pack mint failed for "${body.source}": ${(err as Error).message}`
        );
        throw new HttpException('Could not retrieve the licensed asset', 502);
      }
    }

    const result = await this._fileService.importFromUrl(org.id, body);
    if (body.source === 'unsplash' && body.downloadLocation) {
      await this._stockMediaService.triggerDownload(body.downloadLocation);
    }
    return result;
  }
}
