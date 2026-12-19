import {
  BadRequestException,
  Injectable,
  Logger,
  PipeTransform,
} from '@nestjs/common';
import { fromBuffer, fromFile } from './file-type.compat';
import { detectTextDocument } from '@postmill-ai/provider-kernel';
import { statSync } from 'fs';
import { promises as fs } from 'fs';
import { resolve, relative, isAbsolute } from 'path';
import { tmpdir } from 'os';
import {
  checkUploadLimit,
  UPLOAD_ALLOWED_MIME_TYPES,
} from './upload-limits';
import { convertTiffToPng } from './tiff-conversion';

const ALLOWED_MIME_TYPES = UPLOAD_ALLOWED_MIME_TYPES;

// Resolve a client/multer-supplied path and confine it to the OS temp dir, returning
// the resolved path only when it stays inside tmpdir (else null). The containment test
// is a `path.relative` escape check — the sanitizer shape CodeQL's js/path-injection
// query recognizes — and the sink must use the returned (resolved) value, not the raw input.
const resolveInsideTmp = (p: string): string | null => {
  const resolved = resolve(p);
  const rel = relative(resolve(tmpdir()), resolved);
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? resolved : null;
};

@Injectable()
export class CustomFileValidationPipe implements PipeTransform {
  private readonly _logger = new Logger(CustomFileValidationPipe.name);

  async transform(value: any) {
    try {
      if (!value || typeof value !== 'object') {
        throw new BadRequestException('Invalid file upload.');
      }

      // Skip non-file parameters (org, body, query, etc.)
      if (!('buffer' in value) && !('mimetype' in value) && !('fieldname' in value)) {
        throw new BadRequestException('Invalid file upload.');
      }

      const detected = (value.buffer && Buffer.isBuffer(value.buffer)
        ? await fromBuffer(value.buffer)
        : value.path
          ? await fromFile(value.path)
          : null) ?? await detectTextDocument(value);

      if (!detected) {
        this._logger.warn('Upload rejected: no file type could be sniffed from the uploaded bytes');
        throw new BadRequestException('Could not detect the file type.');
      }
      if (!ALLOWED_MIME_TYPES.has(detected.mime)) {
        // Log the sniffed type (never the filename — no PII) so a rejected
        // upload is diagnosable, and hand the detected mime to the client.
        this._logger.warn(
          `Upload rejected: detected type ${detected.mime} (.${detected.ext}) is not whitelisted`
        );
        throw new BadRequestException(`Unsupported file type (${detected.mime}).`);
      }

      const safeBase = (value.originalname || 'upload')
        .replace(/\.[^./\\]*$/, '')
        .replace(/[\\/]/g, '_')
        .slice(0, 100) || 'upload';

      if (detected.mime === 'image/tiff') {
        // Store TIFF as PNG: Chrome/Edge/Firefox cannot draw TIFF, and keeping
        // the raw bytes would leak an undrawable image into the Designer and
        // every picker. Convert before the size check/quota so they meter PNG.
        const path = value.path ? resolveInsideTmp(value.path) : null;
        if (value.path && !path) {
          throw new BadRequestException('Unsupported file type (image/tiff).');
        }
        let input: Buffer;
        try {
          input = value.buffer && Buffer.isBuffer(value.buffer)
            ? value.buffer
            : await fs.readFile(path!);
          const png = await convertTiffToPng(input);
          value.buffer = png.data;
          value.size = png.data.length;
          value.mimetype = 'image/png';
          value.originalname = `${safeBase}.png`;
          if (path) {
            await fs.writeFile(path, png.data);
          }
        } catch (err) {
          if (err instanceof BadRequestException) throw err;
          throw new BadRequestException('Unsupported file type (image/tiff).');
        }
      } else {
        if (!value.size && value.path) {
          const safePath = resolveInsideTmp(value.path);
          if (safePath) {
            try { value.size = statSync(safePath).size; } catch {}
          }
        }
        value.mimetype = detected.mime;
        value.originalname = `${safeBase}.${detected.ext}`;
      }

      const limitCheck = checkUploadLimit(
        { size: value.size, mimetype: value.mimetype },
      );
      if (!limitCheck.ok) {
        throw new BadRequestException(limitCheck.reason);
      }

      return value;
    } catch (e) {
      if (value?.path) {
        const safePath = resolveInsideTmp(value.path);
        if (safePath) { try { await fs.unlink(safePath); } catch {} }
      }
      throw e;
    }
  }
}
