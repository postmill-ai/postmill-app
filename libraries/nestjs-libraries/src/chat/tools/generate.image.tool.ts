import { randomUUID } from 'crypto';
import { AgentToolInterface } from '@postmill-ai/nestjs-libraries/chat/agent.tool.interface';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { AiDefaultsService } from '@postmill-ai/nestjs-libraries/ai/defaults/ai-defaults.service';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { NotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service';
import { checkAuth } from '@postmill-ai/nestjs-libraries/chat/auth.context';
import {
  parseOrg,
  parseUser,
  requireToolPermission,
} from '@postmill-ai/nestjs-libraries/chat/tools/tool.helpers';
import { safeFetch } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';
import { readResponseCapped } from '@postmill-ai/nestjs-libraries/utils/capped-stream';

const MAX_IMAGE_BYTES = 512 * 1024 * 1024;
const MAX_IMAGE_ERROR = 'Generated image exceeds the 512 MB limit';

/**
 * Decode an inline `data:image/...` generation result locally. `safeFetch` is
 * an SSRF guard for https URLs and deliberately rejects data URLs, so inline
 * provider bytes (e.g. OpenAI gpt-image b64_json) must never reach it.
 */
const decodeDataImage = (url: string): { buffer: Buffer; ct: string } => {
  const commaIdx = url.indexOf(',');
  if (commaIdx === -1) {
    throw new Error('Image download failed (invalid data URL)');
  }
  const header = url.slice(5, commaIdx);
  const ct = (header.split(';')[0] || 'image/png').trim().toLowerCase();
  if (!ct.startsWith('image/')) {
    throw new Error('Image download failed (invalid data URL)');
  }
  const payload = url.slice(commaIdx + 1);
  const isBase64 = header
    .split(';')
    .slice(1)
    .some((part) => part.toLowerCase() === 'base64');
  if (isBase64 && payload.length > 4 * Math.ceil(MAX_IMAGE_BYTES / 3)) {
    throw new Error(MAX_IMAGE_ERROR);
  }
  const buffer = isBase64
    ? Buffer.from(payload, 'base64')
    : Buffer.from(decodeURIComponent(payload), 'utf-8');
  if (buffer.byteLength > MAX_IMAGE_BYTES) {
    throw new Error(MAX_IMAGE_ERROR);
  }
  return { buffer, ct };
};

@Injectable()
export class GenerateImageTool implements AgentToolInterface {
  private readonly _logger = new Logger(GenerateImageTool.name);

  constructor(
    private _aiDefaults: AiDefaultsService,
    private _fileService: FileService,
    private _storageService: StorageService,
    private _notificationService: NotificationService,
  ) {}
  name = 'generateImageTool';

  run() {
    return createTool({
      id: 'generateImageTool',
      description: `Generate image to use in a post,
                    in case the user specified a platform that requires attachment and attachment was not provided,
                    ask if they want to generate a picture of a video.
      `,
      mcp: {
        annotations: {
          title: 'Generate Image',
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      inputSchema: z.object({
        prompt: z.string(),
      }),
      outputSchema: z.object({
        id: z.string(),
        path: z.string(),
      }),
      execute: async (inputData, context) => {
        checkAuth(inputData, context);
        requireToolPermission(context as any, 'generateImageTool', inputData);
        const org = parseOrg(context as any);
        const user = parseUser(context as any);
        // The provider bills at this point. Everything below can still fail
        // (download, storage admission, filing), so the catch below turns any
        // such failure into a durable notice for the requester instead of a
        // silent paid loss.
        const generated = await this._aiDefaults.textToImageResult(org.id, inputData.prompt, {
          userId: user.id,
          storeArtifact: true,
        });
        if (generated.storageUncertain) {
          await this._notifyPaidLoss(org.id, context, 'save-failed');
          throw new Error('Generated image storage outcome could not be confirmed');
        }
        if (generated.storedFile) {
          await this._notifySaved(org.id, user.id, generated.storedFile);
          return generated.storedFile;
        }
        const imageUrl = generated.image || '';
        // Durable identity for the File row this attempt may commit. If
        // saveFile rejects after commit, the row can still be reconciled and
        // its bytes preserved instead of being deleted out from under it.
        const saveAttemptKey = randomUUID();

        let written:
          | { adapter: { removeFile(path: string): Promise<void> }; path: string }
          | undefined;
        let stage: 'download' | 'save' = 'download';
        try {
          let buffer: Buffer;
          let ct: string;
          if (imageUrl.toLowerCase().startsWith('data:image/')) {
            ({ buffer, ct } = decodeDataImage(imageUrl));
          } else {
            const res = await safeFetch(imageUrl);
            if (!res.ok) throw new Error(`Image download failed (${res.status})`);
            // The content-length header is advisory (absent on chunked responses,
            // spoofable), so stream through the running-byte-cap reader — abort as
            // soon as the cap is passed instead of buffering a multi-GB body.
            const declared = Number(res.headers.get('content-length'));
            if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) {
              throw new Error(MAX_IMAGE_ERROR);
            }
            buffer = await readResponseCapped(
              res,
              MAX_IMAGE_BYTES,
              MAX_IMAGE_ERROR,
            );
            ct = res.headers.get('content-type')?.split(';')[0] || 'image/png';
          }
          const ext = ct === 'image/jpeg' ? 'jpg' : ct === 'image/webp' ? 'webp' : 'png';

          stage = 'save';
          const adapter = await this._storageService.getLocalAdapterForOrg(org.id, true);
          // Admit against the real byte count BEFORE the object is written.
          // saveFile cannot be the first check: it ran after this write, and a
          // caller-supplied size is required for cloud adapters that cannot stat
          // the path (otherwise the row and the meter record zero bytes).
          await this._storageService.assertWithinQuota(org.id, buffer.byteLength);
          const path = await adapter.writeBuffer(buffer, ct);
          written = { adapter, path };
          const fileName = `generated-image-${Date.now()}.${ext}`;
          const saved = await this._fileService.saveFile(
            org.id,
            fileName,
            path,
            fileName,
            undefined,
            buffer.byteLength,
            { saveAttemptKey },
          );
          await this._notifySaved(org.id, user.id, saved);
          return saved;
        } catch (err) {
          if (written) {
            const reconciled = await this._reconcileSaveAttempt(
              org.id,
              saveAttemptKey,
            );
            // The row committed even though saveFile's response failed. Return
            // the durable File so its object is preserved and the caller sees
            // the saved image instead of a false loss.
            if (reconciled.status === 'committed') {
              await this._notifySaved(org.id, user.id, reconciled.file);
              return reconciled.file;
            }
            // Delete only when a successful lookup proved no row landed. If the
            // lookup itself failed, preserve the object: it may be referenced.
            if (reconciled.status === 'absent') {
              await written.adapter.removeFile(written.path).catch((cleanupErr) => {
                this._logger.warn(
                  `Failed to remove orphaned generated image ${written!.path}: ${(cleanupErr as Error).message}`,
                );
              });
            }
          }
          const overQuota =
            err instanceof HttpException && err.getStatus() === HttpStatus.PAYMENT_REQUIRED;
          await this._notifyPaidLoss(
            org.id,
            context,
            overQuota
              ? 'storage-quota'
              : stage === 'download'
                ? 'download-failed'
                : 'save-failed'
          );
          throw err;
        }
      },
    });
  }

  /**
   * Determine whether a rejected saveFile call committed its File row. Only a
   * successful lookup returning null proves the object is orphaned; a lookup
   * failure is inconclusive and the caller must preserve the object.
   */
  private async _reconcileSaveAttempt(orgId: string, saveAttemptKey: string) {
    try {
      const file = await this._fileService.findBySaveAttemptKey(
        orgId,
        saveAttemptKey,
      );
      if (file) return { status: 'committed' as const, file };
      return { status: 'absent' as const };
    } catch (lookupErr) {
      this._logger.warn(
        `Failed to reconcile generated image save attempt: ${(lookupErr as Error)?.message}`,
      );
      return { status: 'inconclusive' as const };
    }
  }

  /**
   * A provider-billed image was saved to Files. The chat card may have
   * unmounted or its approval response may have been lost, so leave the
   * requester a durable in-app notice pointing at the file. Best-effort:
   * never fail a save that already happened.
   */
  private async _notifySaved(
    orgId: string,
    userId: string,
    file: { id: string; name: string; path?: string }
  ) {
    try {
      await this._notificationService.notifyGeneratedImageSaved(
        orgId,
        userId,
        file
      );
    } catch (notifyErr) {
      this._logger.warn(
        `Generated image saved notification failed: ${(notifyErr as Error).message}`,
      );
    }
  }

  /**
   * A provider-billed image was discarded. Leave an in-app, requester-targeted
   * record so the loss is visible and retry guidance is clear. Best-effort:
   * never mask the original failure.
   */
  private async _notifyPaidLoss(
    orgId: string,
    context: any,
    reason: 'storage-quota' | 'download-failed' | 'save-failed'
  ) {
    let userId: string | undefined;
    try {
      userId = parseUser(context)?.id;
    } catch {
      // A write caller should always carry a user; if not, there is no
      // requester to address and the original error still stands.
    }
    if (!userId) return;

    try {
      await this._notificationService.notifyGeneratedImageNotSaved(
        orgId,
        userId,
        reason
      );
    } catch (notifyErr) {
      this._logger.warn(
        `Generated image loss notification failed: ${(notifyErr as Error).message}`,
      );
    }
  }
}
