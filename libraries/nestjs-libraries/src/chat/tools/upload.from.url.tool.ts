import { AgentToolInterface } from '@postmill-ai/nestjs-libraries/chat/agent.tool.interface';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { Injectable } from '@nestjs/common';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { checkAuth } from '@postmill-ai/nestjs-libraries/chat/auth.context';
import { safeFetch } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';
import { readResponseCapped } from '@postmill-ai/nestjs-libraries/utils/capped-stream';
import { Readable } from 'stream';
import { fromBuffer } from '@postmill-ai/nestjs-libraries/upload/file-type.compat';
import {
  parseOrg,
  requireWrite,
} from '@postmill-ai/nestjs-libraries/chat/tools/tool.helpers';

// Mirror FileService's MAX_IMPORT_SIZE (not exported) — cap remote reads at 512 MB.
const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;
const MAX_UPLOAD_ERROR = 'File exceeds the 512 MB upload limit';

const ALLOWED_MIME = new Set<string>([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/tiff',
  'video/mp4',
]);

@Injectable()
export class UploadFromUrlTool implements AgentToolInterface {
  constructor(
    private _fileService: FileService,
    private _storageService: StorageService,
  ) {}
  name = 'uploadFromUrlTool';

  run() {
    return createTool({
      id: 'uploadFromUrlTool',
      description: `Upload a remote image or video into the media library from a public URL.
Use this before scheduling a post when the user provides an external media URL (not already hosted on our domain),
so the attachment passes the upload-domain validation. Returns the hosted media { id, path } to use as an attachment.`,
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
          .describe('The public URL of the image or video to upload'),
      }),
      outputSchema: z.object({
        id: z.string().optional(),
        path: z.string().optional(),
        error: z.string().optional(),
      }),
      execute: async (inputData, context) => {
        checkAuth(inputData, context);
        const ctx = context as any;
        requireWrite(ctx);
        const org = parseOrg(ctx);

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
        if (!detected || !ALLOWED_MIME.has(detected.mime)) {
          throw new Error('Unsupported file type.');
        }

        // Count the incoming bytes against the org's hosted storage quota before
        // writing: saveFile's own check only sees the (omitted) size and would
        // otherwise accept an over-quota import and leave an orphaned object.
        await this._storageService.assertWithinQuota(org.id, buffer.length);
        const adapter = await this._storageService.getLocalAdapterForOrg(org.id, true);
        const getFile = await adapter.uploadFile({
          buffer,
          mimetype: detected.mime,
          size: buffer.length,
          path: '',
          fieldname: '',
          destination: '',
          stream: new Readable(),
          filename: '',
          originalname: `upload.${detected.ext}`,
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
            buffer.length
          );
        } catch (error) {
          await adapter.removeFile(getFile.path).catch(() => undefined);
          throw error;
        }
      },
    });
  }
}
