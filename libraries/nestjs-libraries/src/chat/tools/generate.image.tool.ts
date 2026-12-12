import { AgentToolInterface } from '@postmill-ai/nestjs-libraries/chat/agent.tool.interface';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { Injectable } from '@nestjs/common';
import { AiDefaultsService } from '@postmill-ai/nestjs-libraries/ai/defaults/ai-defaults.service';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { checkAuth } from '@postmill-ai/nestjs-libraries/chat/auth.context';
import { parseOrg, requireWrite } from '@postmill-ai/nestjs-libraries/chat/tools/tool.helpers';
import { safeFetch } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';
import { readResponseCapped } from '@postmill-ai/nestjs-libraries/utils/capped-stream';

const MAX_IMAGE_BYTES = 512 * 1024 * 1024;
const MAX_IMAGE_ERROR = 'Generated image exceeds the 512 MB limit';

// readResponseCapped() cancels an async-iterable body after stopping at the
// cap. A WHATWG stream is already locked by its async iterator, so that
// cancel() rejects (KAN-634 fixes the shared reader). Hide cancel here and let
// the iterator's own return() cancel the transfer instead.
function cancelSafeBody(body: unknown): unknown {
  const iterable = body as AsyncIterable<Uint8Array> | undefined;
  if (!iterable || typeof iterable[Symbol.asyncIterator] !== 'function') {
    return body;
  }
  return {
    [Symbol.asyncIterator]: () => iterable[Symbol.asyncIterator](),
  };
}

@Injectable()
export class GenerateImageTool implements AgentToolInterface {
  constructor(
    private _aiDefaults: AiDefaultsService,
    private _fileService: FileService,
    private _storageService: StorageService,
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
        requireWrite(context as any);
        const org = parseOrg(context as any);
        const imageUrl = await this._aiDefaults.textToImage(org.id, inputData.prompt);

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
          {
            body: cancelSafeBody(res.body),
            arrayBuffer: () => res.arrayBuffer(),
          },
          MAX_IMAGE_BYTES,
          MAX_IMAGE_ERROR,
        );
        const ct = res.headers.get('content-type')?.split(';')[0] || 'image/png';
        const ext = ct === 'image/jpeg' ? 'jpg' : ct === 'image/webp' ? 'webp' : 'png';

        const adapter = await this._storageService.getLocalAdapterForOrg(org.id, true);
        const path = await adapter.writeBuffer(buffer, ct);
        const fileName = `generated-image-${Date.now()}.${ext}`;
        return this._fileService.saveFile(org.id, fileName, path, fileName);
      },
    });
  }
}
