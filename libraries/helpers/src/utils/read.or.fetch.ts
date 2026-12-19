import { readFileSync } from 'fs';
import { safeFetch } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';
import { isHttpMediaUrl, resolveUploadPath } from './media.path';

export const readOrFetch = async (path: string) => {
  if (isHttpMediaUrl(path)) {
    const response = await safeFetch(path, { method: 'GET' });
    return Buffer.from(await response.arrayBuffer());
  }

  // Local media is confined to UPLOAD_DIRECTORY. resolveUploadPath rejects
  // traversal and returns the canonical path that is safe to read.
  return readFileSync(resolveUploadPath(path));
};
