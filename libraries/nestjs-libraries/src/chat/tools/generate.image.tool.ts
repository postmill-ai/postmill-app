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
        const imageUrl = await this._aiDefaults.textToImage(org.id, inputData.prompt, {
          userId: user.id,
        });

        let written:
          | { adapter: { removeFile(path: string): Promise<void> }; path: string }
          | undefined;
        try {
          const res = await safeFetch(imageUrl);
          if (!res.ok) throw new Error(`Image download failed (${res.status})`);
          // The content-length header is advisory (absent on chunked responses,
          // spoofable), so stream through the running-byte-cap reader — abort as
          // soon as the cap is passed instead of buffering a multi-GB body.
          const declared = Number(res.headers.get('content-length'));
          if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) {
            throw new Error(MAX_IMAGE_ERROR);
          }
          const buffer = await readResponseCapped(
            res,
            MAX_IMAGE_BYTES,
            MAX_IMAGE_ERROR,
          );
          const ct = res.headers.get('content-type')?.split(';')[0] || 'image/png';
          const ext = ct === 'image/jpeg' ? 'jpg' : ct === 'image/webp' ? 'webp' : 'png';

          const adapter = await this._storageService.getLocalAdapterForOrg(org.id, true);
          // Admit against the real byte count BEFORE the object is written.
          // saveFile cannot be the first check: it ran after this write, and a
          // caller-supplied size is required for cloud adapters that cannot stat
          // the path (otherwise the row and the meter record zero bytes).
          await this._storageService.assertWithinQuota(org.id, buffer.byteLength);
          const path = await adapter.writeBuffer(buffer, ct);
          written = { adapter, path };
          const fileName = `generated-image-${Date.now()}.${ext}`;
          return await this._fileService.saveFile(
            org.id,
            fileName,
            path,
            fileName,
            undefined,
            buffer.byteLength,
          );
        } catch (err) {
          if (written) {
            // The object is already stored. A failed row save must not leave it
            // orphaned — it would consume quota Files cannot show or delete.
            await written.adapter.removeFile(written.path).catch((cleanupErr) => {
              this._logger.warn(
                `Failed to remove orphaned generated image ${written!.path}: ${(cleanupErr as Error).message}`,
              );
            });
          }
          await this._notifyPaidLoss(org.id, context, err);
          throw err;
        }
      },
    });
  }

  /**
   * A provider-billed image was discarded. Leave an in-app, requester-targeted
   * record so the loss is visible and retry guidance is clear. Best-effort:
   * never mask the original failure.
   */
  private async _notifyPaidLoss(orgId: string, context: any, err: unknown) {
    let userId: string | undefined;
    try {
      userId = parseUser(context)?.id;
    } catch {
      // A write caller should always carry a user; if not, there is no
      // requester to address and the original error still stands.
    }
    if (!userId) return;

    const overQuota =
      err instanceof HttpException && err.getStatus() === HttpStatus.PAYMENT_REQUIRED;
    try {
      await this._notificationService.notify({
        orgId,
        category: 'media',
        title: overQuota
          ? 'Generated image not saved — storage is full'
          : 'Generated image not saved',
        message: overQuota
          ? 'Your image was generated and billed, but it could not be saved because this organization has reached its hosted storage limit. Free up space or buy more storage, then generate again.'
          : 'Your image was generated and billed, but saving it to Files failed, so nothing was kept. Generate again when storage is available.',
        link: overQuota ? '/billing' : '/files',
        metadata: {
          reason: overQuota ? 'storage-quota' : 'save-failed',
          requestedBy: userId,
          source: 'chat-generate-image',
        },
        channels: { email: false, push: false, inApp: true, comms: false },
        targetUserIds: [userId],
        inAppTargetUserId: userId,
      });
    } catch (notifyErr) {
      this._logger.warn(
        `Generated image loss notification failed: ${(notifyErr as Error).message}`,
      );
    }
  }
}
