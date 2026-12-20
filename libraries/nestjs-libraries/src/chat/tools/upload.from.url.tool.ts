import { AgentToolInterface } from '@postmill-ai/nestjs-libraries/chat/agent.tool.interface';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { Injectable } from '@nestjs/common';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { StockMediaService } from '@postmill-ai/nestjs-libraries/media/stock/stock-media.service';
import { checkAuth } from '@postmill-ai/nestjs-libraries/chat/auth.context';
import { safeFetch } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';
import { readResponseCapped } from '@postmill-ai/nestjs-libraries/utils/capped-stream';
import { Readable } from 'stream';
import { fromBuffer } from '@postmill-ai/nestjs-libraries/upload/file-type.compat';
import { convertTiffToPng } from '@postmill-ai/nestjs-libraries/upload/tiff-conversion';
import {
  parseOrg,
  requireToolPermission,
} from '@postmill-ai/nestjs-libraries/chat/tools/tool.helpers';
import { URL_IMPORT_MEDIA_MIME_TYPES } from '@postmill-ai/helpers/upload-limits.client';

// Mirror FileService's MAX_IMPORT_SIZE (not exported) — cap remote reads at 512 MB.
const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;
const MAX_UPLOAD_ERROR = 'File exceeds the 512 MB upload limit';

@Injectable()
export class UploadFromUrlTool implements AgentToolInterface {
  constructor(
    private _fileService: FileService,
    private _storageService: StorageService,
    private _stockMediaService: StockMediaService,
  ) {}
  name = 'uploadFromUrlTool';

  run() {
    return createTool({
      id: 'uploadFromUrlTool',
      description: `Upload a remote image or video into the media library from a public URL.
Use this before scheduling a post when the user provides an external media URL (not already hosted on our domain),
so the attachment passes the upload-domain validation. Returns the hosted media { id, path } to use as an attachment.
For a stockSearch result marked contentPack, pass stockId, stockSource and stockType instead of url —
the licensed download is minted server-side; never attach the preview URL.`,
      mcp: {
        annotations: {
          title: 'Upload Media From URL',
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      inputSchema: z.object({
        url: z
          .string()
          .url()
          .optional()
          .describe('The public URL of the image or video to upload'),
        stockId: z
          .string()
          .optional()
          .describe(
            'Content-pack asset id from a stockSearch result marked contentPack'
          ),
        stockSource: z
          .string()
          .optional()
          .describe(
            'Content-pack provider id from a stockSearch result marked contentPack (e.g. vecteezy)'
          ),
        stockType: z
          .enum([
            'photo',
            'photos',
            'vector',
            'vectors',
            'video',
            'videos',
            'sticker',
            'stickers',
            'icon',
            'icons',
            'audio',
          ])
          .optional()
          .describe('The stock kind of the content-pack asset'),
      }),
      outputSchema: z.object({
        id: z.string().optional(),
        path: z.string().optional(),
        error: z.string().optional(),
      }),
      execute: async (inputData, context) => {
        checkAuth(inputData, context);
        const ctx = context as any;
        requireToolPermission(ctx, 'uploadFromUrlTool', inputData);
        const org = parseOrg(ctx);

        const stockId = inputData.stockId?.trim();
        const stockSource = inputData.stockSource?.trim();
        if (stockId || stockSource) {
          if (!stockId || !stockSource) {
            throw new Error(
              'Content pack attachments require both stockId and stockSource'
            );
          }
          if (!this._stockMediaService.isContentPackSource(stockSource)) {
            throw new Error(`Unknown content pack source: ${stockSource}`);
          }
          // Content-pack search results are previews/comps. Mint the licensed
          // download by id — never fetch/attach the preview URL. Keep any
          // licensing attribution the provider discloses on the download
          // response (e.g. Vecteezy) on the saved file.
          const minted: {
            url: string;
            attribution?: Record<string, unknown>;
          } = await this._stockMediaService.importContentPackAsset(
            org.id,
            stockSource,
            stockId,
            inputData.stockType ?? 'photos'
          );
          const file = await this._fileService.importFromUrl(org.id, {
            url: minted.url,
            name: `stock-${stockId}`,
            source: stockSource,
            ...(minted.attribution ? { attribution: minted.attribution } : {}),
            rasterizeSvg: true,
          });
          return { id: file.id, path: file.path };
        }

        if (!inputData.url) {
          throw new Error(
            'Provide a public url, or stockId + stockSource for a content-pack result'
          );
        }

        const response = await safeFetch(inputData.url);

        if (!response.ok) {
          throw new Error('Failed to fetch URL');
        }

        // Cap the read at 512 MB. The content-length header is advisory (absent
        // on chunked responses, spoofable), so stream through the same
        // running-byte-cap reader FileService.importFromUrl uses — abort as
        // soon as the cap is passed instead of buffering a multi-GB body.
        const declared = Number(response.headers.get('content-length'));
        if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES) {
          return { error: MAX_UPLOAD_ERROR };
        }

        let buffer: Buffer;
        try {
          buffer = await readResponseCapped(
            response,
            MAX_UPLOAD_BYTES,
            MAX_UPLOAD_ERROR,
          );
        } catch (e) {
          if (e instanceof Error && e.message === MAX_UPLOAD_ERROR) {
            return { error: MAX_UPLOAD_ERROR };
          }
          throw e;
        }
        const detected = await fromBuffer(buffer);
        // URL import formats (including legacy AVIF/BMP), plus TIFF which is
        // converted to PNG below. WebM/MOV, audio and documents stay upload-only
        // through the regular upload.
        if (
          !detected ||
          (!URL_IMPORT_MEDIA_MIME_TYPES.has(detected.mime) &&
            detected.mime !== 'image/tiff')
        ) {
          throw new Error('Unsupported file type.');
        }

        let bytes = buffer;
        let mimetype = detected.mime;
        let ext = detected.ext;
        if (detected.mime === 'image/tiff') {
          try {
            const png = await convertTiffToPng(buffer);
            bytes = png.data;
            mimetype = 'image/png';
            ext = 'png';
          } catch {
            throw new Error('Unsupported file type.');
          }
        }

        // Count the bytes actually stored against the org's hosted storage quota
        // before writing: saveFile's own check only sees the (omitted) size and
        // would otherwise accept an over-quota import and leave an orphaned object.
        await this._storageService.assertWithinQuota(org.id, bytes.length);
        const adapter = await this._storageService.getLocalAdapterForOrg(org.id, true);
        const getFile = await adapter.uploadFile({
          buffer: bytes,
          mimetype,
          size: bytes.length,
          path: '',
          fieldname: '',
          destination: '',
          stream: new Readable(),
          filename: '',
          originalname: `upload.${ext}`,
          encoding: '',
        });

        // The object is already stored: on any saveFile failure (its own 402
        // quota re-check, a DB error) delete it best-effort so the bytes are not
        // left unmetered, then surface the original error.
        try {
          return await this._fileService.saveFile(
            org.id,
            getFile.originalname,
            getFile.path,
            undefined,
            undefined,
            // Object storage returns a URL, so saveFile cannot stat the path;
            // pass the byte length or the row is metered as 0 bytes.
            bytes.length
          );
        } catch (error) {
          await adapter.removeFile(getFile.path).catch(() => undefined);
          throw error;
        }
      },
    });
  }
}
